# Plan Ideal — Finalisasi Settings Desktop

Tanggal: 2026-12-24
Status: rencana, belum ada perubahan kode.
Prinsip: flat, minimalis, tanpa border/shadow/modal baru; empat tab tetap;
kontrak RPC aditif; setiap perubahan lewat test terarah.

## 1. Arsitektur target

```
desktop/src/mainview/
  settings/
    settings-state.ts          # satu store state Settings + reset eksplisit
    settings-controller.ts     # buka/tutup, tab, fokus, scroll, delegasi
    settings-tabs.ts           # metadata tab + preferensi
    settings-shell.ts          # kerangka modal + ikon via biIcon
    settings-parts.ts          # view murni General + provider info/key
    settings-shortcuts.ts      # data + render shortcut
    settings-models.ts         # filter/render helper model
    settings-providers.ts      # validasi + helper view provider
    settings-motion.ts         # role animasi/reduced-motion terpusat
```

### Store state minimal

Satu objek per modal (bukan variabel tersebar):

```ts
type SettingsRuntimeState = {
  tab: SettingsTab
  provider: {
    open: boolean
    editingId: string | null
    draft: { baseUrl: string; apiKey: string }
    baseline: { baseUrl: string; apiKey: string }
    saving: boolean
    testing: boolean
    error: string
    search: string
    pendingDeleteId: string | null
  }
  models: { searchOpen: boolean; query: string; navIndex: number }
}
```

Semua reset terjadi di satu `resetSettingsRuntime()` saat modal ditutup atau
tab berpindah; tidak ada state yang tertinggal antar sesi.

## 2. Perbaikan per area

### 2.1 Provider
- `provider.clearKey` mengembalikan status `secretDeleted?: boolean`; UI
  menampilkan peringatan redup bila secret keystore gagal dihapus (fail-closed).
- `provider.test` memakai opsi cache-local (`detectModels(..., { bypassCache: true })`
  atau cache key sekali pakai) — jangan `clearDetectCache()` global yang
  memengaruhi sync lain.
- Error map: URL invalid → dekat Base URL; key kosong/401 → dekat API Key;
  jaringan → strip bawah form.
- Label “Save” diselaraskan menjadi “Simpan” di locale Indonesia.
- Query pencarian provider disimpan di store; reset hanya saat modal ditutup.

### 2.2 Models
- Incremental penuh: daftar utama + recent memakai node keyed yang sama;
  aktivasi model hanya mem-patch class/aria tanpa membuat ulang elemen.
- Delegasi event pada container (`click`, `change`) menggantikan pemasangan
  handler per baris setiap paint.
- Indikator loading redup di dekat judul saat refresh meta; error inline ringan.
- Benchmark 500+ model: target input search < 16ms per frame di WebView2 dan
  tidak ada layout jump.

### 2.3 General / Notifikasi
- Saat notifikasi diaktifkan, cek izin OS bila API tersedia; jika ditolak,
  tampilkan status redup “Izin notifikasi sistem belum aktif”.
- Hint saat tanpa sesi dipertahankan; tidak menambah modal.

### 2.4 Shell & ikon
- Ganti markup ikon manual di `settings-shell.ts` dengan helper `biIcon` agar
  atribut `aria-hidden`, ukuran, dan konsistensi sama.
- Tab mobile horizontal: pastikan bisa di-scroll keyboard dan tidak memotong
  label; tidak menambah tombol baru.

### 2.5 Motion/efek
- Rename/perbaiki `provider-drill-leave`:
  - `enter`: konten baru masuk dari kanan (opacity/translate singkat);
  - `leave`: konten keluar ke kiri; atau hapus kelas leave dan gunakan enter
    saja agar tidak menyesatkan.
- Pusatkan aturan reduced-motion Settings di satu blok; pastikan tidak ada
  animasi width/layout berkelanjutan.
- Perubahan state (aktif model, status key) tidak memakai fade; cukup warna,
  bobot, dan centang instan.
- Jangan menambah stagger pada daftar panjang; stagger hanya section General
  bila diinginkan.

## 3. Tahapan eksekusi

### Tahap 1 — state & provider (P0)
1. Buat `settings-state.ts` store + reset terpusat; migrasikan variabel global.
2. Tambah status hasil clear key + penanganan kegagalan.
3. Tambah bypass cache lokal untuk `provider.test`.
4. Map error per field + label Simpan dwibahasa.

### Tahap 2 — models & motion (P1)
1. Keyed incremental untuk recent + patch aktif tanpa rebuild.
2. Delegasi event container.
3. Perbaiki semantics provider-drill-leave + blok reduced-motion final.
4. Ganti ikon shell ke `biIcon`.

### Tahap 3 — controller final & test (P2)
1. Ekstrak handler per tab ke controller tipis; `index.ts` hanya delegasi.
2. Test DOM/interaksi:
   - dirty provider + konfirmasi inline;
   - test connection busy→sukses/gagal;
   - clear key + kegagalan keystore;
   - filter provider persist;
   - incremental model search tidak kehilangan fokus;
   - shortcut source tunggal;
   - notification permission fallback.
3. Benchmark 500+ model.
4. Smoke WebView2 nyata semua tab + reduced-motion.

## 4. Mitigasi risiko

- Migrasi state dilakukan bertahap dengan wrapper kompatibel; ID/kelas DOM
  dipertahankan.
- Setiap tahap harus lolos `tsc`, lint, test Settings sebelum lanjut.
- Perubahan motion tidak menambah durasi hardcoded; hanya token yang ada dan
  selalu ada override reduced-motion.
- Perubahan backend hanya aditif dan tidak pernah mengirim nilai secret ke
  renderer atau log.
- Bila ekstraksi controller memperbesar risiko regresi, pertahankan view builder
  murni dan delegasikan handler setelah test DOM tersedia.

## 5. Kriteria selesai

- Tidak ada state Settings yang bocor antar pembukaan modal.
- Test interaksi Settings lulus; benchmark model memenuhi target.
- Reduced-motion tidak menjalankan animasi layout/width.
- Smoke WebView2 nyata lulus untuk General/Models/Providers/Shortcuts.
- Tidak menambah border/shadow/tema/modal baru.
