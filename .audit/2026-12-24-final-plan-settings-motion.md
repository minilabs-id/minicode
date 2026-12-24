# Plan Final Perbaikan Settings + Motion/Efek

Tanggal: 2026-12-24
Status: rencana eksekusi, belum ada perubahan kode.
Referensi audit:
- `.audit/2026-12-24-plan-penyempurnaan-settings.md`
- `.audit/2026-12-24-audit-mendalam-settings-motion.md`

## 1. Ringkasan keputusan

Fokus pada perbaikan yang terasa tanpa menambah kerumitan UI:
- Flat, minimalis, tanpa border/shadow/kartu baru.
- Empat tab tetap: General, Models, Providers, Shortcuts.
- View dan state ringan dipertahankan di modul terpisah
  (`settings-parts.ts`, `settings-tabs.ts`); controller dipecah bertahap.
- Motion memakai token yang sudah ada, menghormati `prefers-reduced-motion`,
  dan menghindari animasi layout pada daftar panjang.

## 2. Temuan + risiko + mitigasi

| Temuan | Risiko | Mitigasi |
|---|---|---|
| Clear key hanya mengosongkan referensi config | Secret yatim di keystore | Panggil `deleteSecret` untuk referensi `keystore:`/`local-keystore:` setelah config tersimpan; abaikan kegagalan dengan log aman |
| Test connection tanpa state sibuk jelas | User klik berulang / ragu | Ubah label tombol menjadi “Menguji…”, spin ikon mengikuti reduced-motion, disable selama request |
| `provider.test` memakai cache `detectModels` | Hasil tes stale | Tambah opsi `bypassCache`/`clearDetectCache` atau parameter test; cache normal tetap untuk sinkronisasi |
| Pencarian provider hilang setelah repaint | User mengulang pencarian | Simpan `providerFilterQuery` di state modul; pulihkan input dan filter saat kembali ke list |
| Error provider hanya satu baris umum | Sulit tahu field salah | Petakan error validasi URL/key ke field; error jaringan tetap di bawah field key |
| Models rebuild penuh setiap input | Jank untuk ratusan model | Render daftar hasil secara incremental / debounce ringan; pertahankan fokus & scroll; jangan rebuild node aktif |
| `Context unknown` berulang | Noise visual | Tampilkan hanya saat hover/fokus atau sembunyikan untuk model tanpa metadata |
| Tidak ada indikator loading model | User tidak tahu proses sync | Status redup “Memuat model…” di dekat judul; error inline ringan |
| Shortcuts statis | Drift dari handler | Jadikan satu tabel data terstruktur (grup, keys, desc, context) dan render dari situ |
| Handler Settings masih raksasa | Regresi sulit dilacak | Ekstrak controller per tab bertahap; view helper tetap murni |
| Modal/pane motion tanpa reduced-motion lengkap | Aksesibilitas & kenyamanan | Blok reduced-motion global untuk Settings dan komponen turunannya |
| Search slot animasi width | Layout/paint tiap frame | Batasi pada transform/clip atau nonaktifkan di reduced-motion |
| `provider-drill-leave` arah masuk | Motion membingungkan | Ubah menjadi exit nyata atau hapus kelas leave dan pakai crossfade transform singkat |
| Provider `enter`/pane rise | Terlalu banyak motion serentak | Stagger hanya pada section General, bukan daftar panjang |
| State provider global tersebar | Sulit diuji | Bungkus state provider ke controller/store kecil tanpa mengubah DOM id |

## 3. Arsitektur yang dituju

```
desktop/src/mainview/
  settings-parts.ts        # view murni: header, shell, General, provider info
  settings-tabs.ts         # tab metadata + preferensi tab terakhir
  settings-motion.ts       # (baru) helper durasi/kelas motion + reduced-motion
  settings-controller.ts   # (bertahap) state + event per tab
  index.ts                 # hanya wiring tipis / kompatibilitas
```

Aturan:
- View murni: menerima state + callback, tidak memanggil RPC.
- Controller memegang state sementara (`providerDraft`, query search, loading)
  dan memanggil RPC; tidak mengubah DOM langsung kecuali fokus/scroll.
- Test unit untuk helper; test DOM/interaksi untuk alur utama.
- Kontrak RPC aditif (`provider.test`, `provider.clearKey` sudah ada).

## 4. Rencana tahapan

### Fase 0 — keamanan & kejelasan (P0)
1. `provider.clearKey` di `cli/commands/daemon-interactive.ts`:
   - simpan referensi apiKey lama sebelum dikosongkan;
   - setelah update config sukses, hapus secret keystore bila prefix
     `keystore:` atau `local-keystore:` via `deleteSecret`;
   - jangan pernah mencatat nilai key ke log.
2. Test connection UI:
   - tambah state `providerTesting`;
   - label tombol “Menguji…” + spinner saat berjalan;
   - disable tombol Save/test selama proses.
3. Test connection backend:
   - tambah jalur bypass cache (mis. `detectModels(..., { bypassCache: true })`
     atau `clearDetectCache()` sebelum request test).
4. Error mapping field:
   - URL invalid → error dekat Base URL;
   - API key kosong/401 → error dekat API Key;
   - gangguan jaringan → error umum bawah form.

### Fase 1 — UX state & performa (P1)
1. Provider search state persist; filter pulih saat kembali dari form.
2. Models:
   - incremental render/search, debounce 60–100ms bila perlu;
   - pertahankan node aktif/fokus; hilangkan rebuild penuh saat query sama;
   - sembunyikan/ringkas teks “Context unknown”;
   - status “Memuat model…” dan error inline.
3. Shortcuts:
   - tabel data terstruktur dengan grup Chat / Navigasi / Dialog / Settings;
   - deskripsi lebih spesifik per konteks;
   - render dari tabel yang sama.
4. General:
   - hint singkat saat tanpa sesi;
   - status izin notifikasi OS bila API tersedia (tanpa modal baru).

### Fase 2 — arsitektur & motion (P2)
1. Ekstrak controller per tab (`settings-providers-controller.ts`,
   `settings-models-controller.ts`, dst.) secara bertahap; jaga id/kelas DOM.
2. Motion:
   - tambah blok `@media (prefers-reduced-motion: reduce)` yang mencakup
     `.settings-modal`, backdrop, `.settings-pane[data-enter]`,
     `.model-search-slot`, `.model-search-toggle`, `.provider-drill-*`,
     tombol busy, `.provider-state`;
   - ganti transisi width search dengan transform/clip atau matikan saat
     reduced-motion;
   - perbaiki `@keyframes provider-drill-leave` menjadi exit nyata;
   - stagger ringan hanya pada section General (mis. 20ms), daftar model tidak
     pakai stagger;
   - semua durasi memakai token `--dur-*` dan `--ease-morph`;
   - tidak ada fade/scale pada elemen data kritis; perubahan state cukup
     transform/opacity singkat atau instan.

## 5. Verifikasi & kriteria selesai

- Unit test:
  - clear key menghapus secret keystore (fake keystore/deleteSecret);
  - provider.test bypass cache;
  - helper error field.
- Test DOM/UI:
  - Test connection busy→success/error;
  - clear key inline-confirm;
  - search provider persist;
  - model filter incremental tidak kehilangan fokus;
  - shortcuts dirender dari data tunggal.
- Motion:
  - test CSS/contract untuk reduced-motion Settings;
  - tanpa animasi width pada reduced-motion;
  - provider drill leave benar-benar exit.
- Benchmark ringan: render daftar 500 model saat input search; target tidak ada
  layout jank berulang.
- Smoke WebView2 nyata: Settings seluruh tab, test connection, clear key,
  model search, reduced-motion.
- `tsc` root + Desktop, lint, test terkait; tidak menjalankan gate penuh tanpa
  aba-aba pemilik.

## 6. Risiko rollout

- Semua perubahan dibagi per fase; jangan mengubah kontrak RPC lama.
- Bila ekstraksi controller mulai mengubah DOM id/kelas, hentikan dan pertahankan
  wrapper kompatibel.
- Bila animasi baru terasa berat, default ke transform/opacity dan kurangi
  durasi sebelum menambah pengecualian.
- Perubahan clear key tidak boleh menyentuh provider lokal secara global di luar
  config global yang dipakai UI Desktop.
