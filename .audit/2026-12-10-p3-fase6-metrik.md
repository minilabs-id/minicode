# P3 Fase 6 — metrik boot/peek/spawn/phase (2026-12-10)

Status: **terinstrumentasi**. Flag `MINICODE_DESKTOP_PEEK` tetap default
**off**; metrik default **off** (opt-in) agar tidak ada IO tambahan di rilis.

## Cara menyalakan & membaca

```bash
MINICODE_DESKTOP_METRICS=1 bun run desktop:dev   # atau jalankan app Desktop
cat ~/.minicode/desktop-metrics.jsonl            # JSONL, satu baris per event
```

- Lokasi: `<MINICODE_HOME|~>/.minicode/desktop-metrics.jsonl`.
- Rotasi: berkas > 1 MB digeser ke `desktop-metrics.jsonl.1` (cek tiap 64 tulis).
- Tidak ada path workspace/isi prompt di metrik; `sid` (hex) ikut untuk
  korelasi boot ↔ peek ↔ spawn.
- Kegagalan tulis diabaikan: metrik tidak pernah menggagalkan boot/aksi.

## Definisi

| Metric | Kapan | Isi |
|---|---|---|
| `boot_ms` | open pertama setelah `DaemonManager` dibuat (bootstrap renderer) | `ms`, `phase` (`peek`/`live`/`idle`), `sid?` |
| `peek_ms` | setiap open yang dilayani proyeksi lokal | `ms`, `sid`, `messages`, pecahan `snapshotMs` (sidebar), `sessionMs` (proyeksi sesi), `stateMs` (meta + DTO) |
| `spawn_reason` | hanya saat proses daemon benar-benar lahir (bukan attach/pool) | `reason`, `ms` (spawn+connect) |
| `phase_transition` | saat fase tampilan berubah | `from`, `to`, `reason` |

`reason` spawn: `open-live`, `list-sessions`, `manage`, `prompt`, `control`,
`rewind`, `meta`, `settings`, `unspecified`. Transisi fase: `boot`, `switch`,
`first-prompt`, `owner-live`, `watch`, `no-provider`.

## Baseline (harness, tanpa daemon)

- Mesin: Intel i7-10700T, Windows x64, Bun 1.4.3.
- Skenario: sesi 1.900 pesan + sesi 1 pesan, config/DB di HOME temp.
- Perintah: `bun .audit/desktop-metrics-baseline.ts`.
- Hasil (dua run, kisaran):

| Ukuran | Hasil | Target |
|---|---|---|
| `boot_ms` (1.900 pesan) | **84–97 ms** | design ~120 ms |
| `peek_ms` total (1.900 pesan) | **86,7–92,7 ms** | — |
| `peek_ms.sessionMs` (proyeksi sesi saja) | **21,9–24,9 ms** | ~50 ms |
| `peek_ms.stateMs` (1.900 pesan, buka pertama) | **56,5–58,0 ms** | — |
| `peek_ms.stateMs` (buka kedua, cache 15 dtk) | **7,4–8,8 ms** | — |
| `peek_ms` pindah ke sesi 1 pesan | **19,2–21,8 ms** | — |
| pecahan boot (1.900 pesan) | snapshot 8,3–9,9 / sesi 21,9–24,9 / state 56,5–58,0 ms | — |

Interpretasi:

- `#buildPeekState` tidak lagi membaca `readWorkspaceSessionsSnapshotReadOnly`
  kedua kalinya; snapshot sidebar dipakai ulang dari pemanggil. Penghematannya
  kecil (SQLite/OS cache sudah panas), jadi `stateMs` **tidak berubah** — bukan
  snapshot ganda yang menjadi biaya.
- `stateMs` hampir seluruhnya `loadLocalWorkspaceMeta` **pertama** per proses:
  probe terpisah (workspace sesi 1.900 pesan) memberi **57,6 ms cold** vs
  **0,3 ms warm**. Pemicunya `listWorkspaceFiles` → spawn `git ls-files`
  (cache 15 dtk). Buka kedua dalam 15 dtk turun ke 7,4–8,8 ms, konsisten.
- Proyeksi sesi sendiri masih di bawah target ~50 ms.
- Total state lokal di bawah target design ~120 ms. Kandidat optimasi berikutnya
  (bila diminta): hilangkan spawn `git` dari jalur boot peek, misalnya daftar
  berkas ditunda sampai mount atau memakai walk sinkron untuk boot.
- `spawn_reason` diverifikasi oleh E2E `desktop/test/daemon-manager.test.ts`
  (reason `prompt` saat prompt pertama dari peek); angka `ms` tercatat di
  JSONL mesin yang menjalankan test.

## Verifikasi

- `bun x tsc --noEmit` → 0.
- `bun x tsc --noEmit -p desktop/tsconfig.json` → 0.
- `bun test desktop/test/desktop-metrics.test.ts desktop/test/desktop-store.test.ts desktop/test/daemon-manager.test.ts`
  → **59 pass, 0 fail, 1040 expect()**.
- `bun .audit/desktop-metrics-baseline.ts` → exit 0, `phase:"peek"`,
  `bootMessages: 1900`, tanpa daemon.

## Rekomendasi

1. Flag `MINICODE_DESKTOP_PEEK` tetap off sampai ada QA visual + metrik dari
   perangkat pemilik; instrumen ini opt-in jadi aman dinyalakan saat QA.
2. Sebelum memutuskan default flag, ukur `boot_ms` dengan flag on/off di
   perangkat yang sama (metrik ini sudah menyediakannya).
3. Snapshot ganda di `#buildPeekState` sudah dihapus; hasil ukur ulang ada di
   atas (`stateMs` tetap ~57 ms karena didominasi spawn `git ls-files` pada
   `loadLocalWorkspaceMeta` pertama).
4. `first_token_ms` (rencana awal) belum diinstrumentasi; bukan bagian dari
   permintaan ini.
