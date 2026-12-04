# Audit performa — turn MiniCode (2026-12-04)

## Ruang lingkup
Checkout v0.53.4 + 24 file modification belum ter-commit (termasuk daemon dan
`src/ui/tui/transcript.ts`). Audit statis read-only; tidak ada test/gate/bench yang
dijalankan saat temuan dibuat. Fokus: biaya sejak prompt masuk sampai turn selesai,
termasuk streaming dan render. Kesimpulan: bottleneck ada di kerja berulang di
render dan estimasi, bukan di router/network. Catatan AGENTS.md: gate tidak dijalankan
tanpa aba-aba pemilik.

## Temuan

1. TINGGI — render streaming
   - `src/ui/tui/transcript.ts:1753-1762` me-wrap seluruh `thinkingArea` tiap frame
     hanya untuk mengambil `MAX_THINKING_ROWS` terakhir.
   - `:1062-1068` `split("\n")` pada ekor thinking setiap chunk.
   - `:2268-2284` sanitasi + normalisasi `pending` diulang per paint sampai ambang 4096.
   - `src/ui/tui/app.ts:3795-3829` memadatkan ulang seluruh frame. Repaint sudah
     coalesce 30 ms di `:783-793`, jadi ini biaya per frame, bukan per token.

2. TINGGI — estimasi konteks per stream
   - `src/app/session.ts:1239-1255` dan `:1360-1377` meng-estimasi ulang history +
     system + tools saat BPE/faktor kalibrasi aktif.
   - `computeLiveSystem()` (`:999-1009`) selalu membuat string baru sehingga cache
     regex estimator tidak kena di `:1218,1240,1252,1362,1374,1586`.
   - `:1370-1405` `calibrations.snapshot()` + incremental counter per event SSE
     (murah, tetapi jumlahnya mengikuti jumlah chunk).

3. SEDANG — prompt statis (startup/sub-agent, bukan tiap turn)
   - `src/policy/context.ts:264-271,451-462` cache in-flight dihapus di `finally`.
   - `:430` dan `:524-527` memformat repo-map dua kali per build.
   - `src/repo/repomap.ts:573-596` `quickStamp` melakukan hingga 24 `statSync`.

4. SEDANG — churn event
   - `src/providers/guards.ts:132-156,190` `clearTimeout` + `setTimeout` tiap frame SSE.
   - `src/presentation/adapter.ts:555-571` menyalin array handler tiap `publish()`,
     termasuk `model.delta`.

5. RENDAH — dispatch
   - `src/runtime/dispatch.ts:320-345` dua `save()` per transisi; tiap `save()`
     menyalin history, menyapu Map, lalu `emit()`.

## Rencana
- Baseline: `MINICODE_DEBUG_PERF=1` → `perfReport()` di `cli/index.ts:165-169`;
  `bun scripts/bench-render.ts --json` untuk render; `durationMs` di trace
  `cli/index.ts:813-829`. `bench/runner.ts:205-217` mengukur end-to-end, tetapi
  `--fake` hanya smoke.
- Tahap 1: cache hasil format repo-map; hitung sekali estimasi system/tools per
  stream; ekor thinking inkremental + wrap hanya ekor; turunkan ambang cache
  prefix pending; deadline timer idle dengan satu timer.
- Tahap 2 (setelah ada angka): salinan handler dan dua `save()` di dispatch.
- Tunda diff frame per-cell: menyentuh writer/contract FROZEN → perlu konfirmasi
  pemilik.

## Verifikasi & batas
- Instrumentasi existing: `src/lib/perf-debug.ts`, `test/perf-instrumentation.test.ts`,
  `docs/environment.md:75`. Jangan turunkan ambang gate tanpa bukti + persetujuan.
- Angka latency belum tersedia; temuan ini prioritas berdasarkan biaya kode, bukan
  pengukuran.
- Ulangi audit setelah perubahan daemon selesai dan working tree bersih.
- Sesi build ini tidak menerapkan optimasi performa; rencana di atas masih menunggu
  baseline terukur. Perubahan kode yang dilakukan hanya perbaikan UI/UX kecil.
