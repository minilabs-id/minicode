# vendor/minicore — HOST-EDITABLE (unfrozen)

Salinan MiniCore yang kini **dapat diedit langsung di host** sejak v0.16.0
(keputusan pemilik 2026-11-10: "vendor beku" DIHAPUS agar pengembangan seam
host tidak terhambat di tengah banyak perubahan/upgrade).

Nilai pin di bawah adalah **referensi historis** (provenance sumber asal),
**bukan invarian keras**. `bun run vendor:check` tidak lagi dipakai sebagai
gate; test verifikasi fingerprint dinyatakan nonaktif bersamaan keputusan
unfreeze ini (lihat `test/import-convention.test.ts`,
`test/pack-integrity.test.ts`, `test/phase6ae-vendor-eol.test.ts` yang di-skip).
Bila suatu saat vendor dibekukan kembali, jalankan `bun run vendor:minicore`
lalu pulihkan test tersebut.

- source commit: `0d33571047c0ed3778986108fd42e4bde6828bb0`
- source hash: `c8d214bb8d5eea86`
- overlay sha256: `fa3e3a789782523c3de99c2d31c173789a7fee2bf0f8087267c222ce9b4eebcf`
- files: 20
- hash: `4cee16b60d65d18f`
- shipped hash: `b714c2adc59ea720` (18 file)

Perbarui referensi dengan `bun run vendor:minicore` (butuh `../minicore`).

## Sentuhan host (di luar provenance sumber)

Dicatat agar saat vendor di-upgrade dari upstream, perubahan ini tidak hilang:

- `src/core/session.ts` — seam `Session.steer()` + antrean `pendingSteers`
  (steering disisipkan di batas step, bukan tengah stream). Antrean dibersihkan
  di `finally` `run()` supaya turn tetap transaksional; `safeTurnBoundary` juga
  membuang `user` yang belum dibalas dari histori turn yang terputus; serta
  opsi `wireTools` untuk meneruskan filter tool aktif ke `Session.contextTokens`.
- `src/core/loop.ts` — `drainSteers()` di awal turn/awal step, penagihan
  `stepIndex` untuk request lanjutan hasil steering (`usage.steps`/`maxSteps`),
  akumulasi `reasoning_blocks` ke `AssistantMessage.reasoningBlocks`,
  serta `wireTools` opsional di `contextTokens()`/`fixedContextTokens()` agar estimasi sinkron dengan wire filter.
- `src/core/types.ts` — kolom opsional aditif `AssistantMessage.reasoningBlocks` untuk replay blok thinking terotentikasi.
- `src/core/tokens.ts` — memo `WeakMap` berbasis `TokenEstimator.cacheKey` pada `estimateMessage`,
  `estimateMessages`, `estimateTools`, dan `estimateSystem` (`O(1)` per pesan/tool); serta
  `estimateVisionTokens()` (flat 1.500 / patch-based) — estimator byte-base64 lama tetap
  diekspor sebagai `estimateImageTokens` untuk data URL teks.
- `src/providers/openai-compat.ts` — tool result bergambar dipisah menjadi teks +
  placeholder di role `tool`, lalu synthetic `user` message setelah run tool (Chat
  Completions tidak menerima `image_url` di role `tool`), pengabaian
  `reasoning_effort` saat `request.disableThinking === true`, echo
  `reasoning_content` dibatasi ke tool-loop turn aktif secara default (override
  `MINICORE_REASONING_HISTORY=all|none` untuk kompatibilitas provider), serta
  jawaban kosong (tanpa teks/tool call, mis. reasoning-only + finish stop)
  dilempar sebagai `ProviderError("server")` agar di-retry dan gagal eksplisit.
- `src/core/provider.ts` — field opsional aditif `StreamRequest.disableThinking`
  dan `StreamRequest.purpose` untuk panggilan sampingan (kompaksi/judul).

Kontrak seam: steering hanya diterima saat turn aktif (`steer()` = `false` saat
idle); pesan yang belum tersalur ketika turn gagal hilang bersama turn itu.