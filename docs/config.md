# Config & Provider

Di mana pengaturan dan data Minicode tinggal, bagaimana file lokal yang tak tepercaya diperlakukan, dan provider mana yang bisa dipakai.

## Skema `.minicode/config.json`

```json
{
  "providers": [{
    "id": "my-provider", "baseUrl": "...", "apiKey": "...",
    "models": ["gpt-4o"], "contextWindows": { "gpt-4o": 128000, "*": 32000 }
  }],
  "mcpServers": [
    { "id": "fs", "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem"] },
    { "id": "remote", "url": "https://mcp.example.com/mcp", "headers": { "authorization": "Bearer xxx" } }
  ],
  "lspServers": [{ "ext": ".ts", "command": "typescript-language-server", "args": ["--stdio"] }],
  "verifyCommand": "bun run typecheck",
  "bashAllowlist": ["git status*", "bun test*", "npm run build*"]
}
```

- `providers` — bisa juga diisi lewat wizard/`minicode config add`/`/provider`; lihat daftar preset di bawah.
- `providers[].contextWindows` — batas konteks dalam token per model; exact model ID menang, lalu key `"*"` menjadi fallback provider. Nilai boleh **angka** (`128000`) atau **string preset** (`"128k"`, `"1m"`, `"1024x1024"`, `"auto"`); `"auto"` berarti hapus nilai dan kembali ke deteksi otomatis. Karena gateway memakai alias model, MiniCode memakai **fallback 131.072 token (128K)** untuk alias generik (`auto`/`best`/...) maupun model tak dikenal lainnya; jendela eksak tersedia lewat katalog built-in (keluarga umum), overlay `minicode pricing sync` (models.dev), dan **tokenizer presisi on-demand** dari HuggingFace untuk model open. `--context-window` mengalahkan nilai config selama sesi itu.

  **Provider yang tidak melaporkan kapasitas** (gateway lokal, endpoint kompatibel, alias): setel manual — nilai tersimpan berlabel `user` sehingga `minicode sync` **tidak** menimpanya:

  ```bash
  minicode config context-window                        # daftar semua nilai eksplisit
  minicode config context-window <provider>             # nilai satu provider
  minicode config context-window <provider> <model> 128k
  minicode config context-window <provider> <model> 1024x1024
  minicode config context-window <provider> <model> auto   # kembali deteksi otomatis
  ```

  Di dalam sesi, perintah yang sama tersedia sebagai `/context`:

  ```
  /context              # tabel jendela efektif tiap model + asal angkanya
  /context 200k         # set untuk model aktif (langsung dipakai turn berikutnya)
  /context auto         # kembali ke deteksi otomatis
  ```

  Tabel `/context` memakai rantai resolusi yang sama dengan router, jadi angka
  yang tampil tidak bisa berbeda dari yang benar-benar dipakai. Kolom **Asal**
  menyatakan siapa yang memutuskan: `manual` (pilihan Anda, dikunci terhadap
  `sync`), `endpoint` (metadata `/models`, boleh ditimpa), `katalog`,
  `models.dev`, `flag` (`--context-window`), `config` (nilai level provider tanpa asal spesifik), atau `default aman`. Perubahan
  `/context` langsung berlaku pada sesi yang sedang berjalan — tidak perlu
  restart.

  Pilihan yang diterima mengikuti ukuran yang benar-benar dipakai model produksi: `16K`, `32K`, `64K`, `128K`, `200K`, `256K`, `400K`, `500K`, `1M`, `1M (1024²)`, `1.05M`, `2M`, `4M`, `10M`, ditambah angka eksak. **Tiga varian 1M** disengaja karena memang berbeda: `1000000` (Anthropic/DeepSeek/Qwen), `1048576` (Google/Gemini, Kimi, GLM), `1050000` (OpenAI) — selisihnya sampai ~50K token.
- `mcpServers` — dua bentuk: stdio (`command`+`args`) dan HTTP (`url`+opsional `headers`). Detail transport di [MCP & LSP](mcp-lsp.md).
- `verifyCommand` — dipakai `--verify` bila auto-detect tidak menemukan (urutan deteksi: `typecheck` → `lint` → `test` → `tsconfig`, lalu `pyproject`/`pytest.ini`/`tox.ini` → pytest, `Cargo.toml` → cargo, `go.mod` → go, `composer.json` → composer, `Makefile` target `check`/`test`). Bentuk lama (string tunggal) tetap didukung.
- `verifyCommands` — rangkaian perintah verify (aditif), bentuk `string[]` atau `[{ "id": "typecheck", "run": "bun x tsc --noEmit", "timeoutMs": 180000, "parser": "bun" }]`. Precedence: env `MINICODE_VERIFY_CMD` > `verifyCommands` > `verifyCommand` > auto-detect (auto-detect hanya saat repo dipercaya / `--allow-local-config`). Maksimal 8 perintah.
- `verifyMode` — `fail-fast` (default; berhenti di kegagalan pertama) atau `always` (jalankan semua untuk laporan lengkap).
- `bashAllowlist` — pola glob perintah bash tambahan yang dianggap aman. Precedence: env `MINICODE_BASH_ALLOWLIST` > `bashAllowlist` (config) > daftar bawaan. Di daftar narrow pola config **menggantikan seluruh** bawaan; di daftar developer (fallback tanpa sandbox, `restrictBash`) pola config **menambah**. Artinya, bila override aktif, penambahan bawaan (mis. `tree`/`du`/`df`/`date`/`uname`) tidak ikut dipakai — sertakan sendiri pola yang dibutuhkan. Perintah majemuk diperiksa per segmen — lihat [Policy & Sandbox](policy-sandbox.md).

## Pengaturan provider langsung (Base URL + API key)

Tidak ada daftar provider terdaftar bawaan: baik wizard setup awal maupun `/provider` → `a` (Tambah) langsung meminta **Base URL** dan **API key** untuk gateway OpenAI-compatible atau Anthropic mana pun.

Alur: wizard / `/provider` → isi `Base URL` & `API key` (ter-masking) → auto-detect models via `GET /models` timeout 4 dtk → provider otomatis pindah saat pilih model beda provider (tanpa restart, via `reloadProviders()`).

## Autentikasi: Base URL + API key

```bash
# Satu-satunya jalur login: Base URL + API key
minicode config add --baseUrl https://api.openai.com/v1 --apiKey sk-…
minicode config set-key openrouter   # simpan key di keyring OS, config tinggal referensi
```

Login OAuth (device-code) dihapus. Setiap provider wajib punya API key: entri tanpa kunci tidak dibangun saat runtime dan dilaporkan sebagai peringatan, bukan dikirim dengan header `Authorization` kosong.

## Keyring OS (ganti plaintext config)

```bash
minicode config set-key openrouter      # pindah API key ke OS store, config tinggal referensi
minicode config delete-key openrouter   # lupakan (provider nonaktif sampai di-set ulang)
```

Windows memakai DPAPI user-scope (hanya user ini yang bisa membuka); selain itu berkas chmod 600 dengan label jujur `plain-file` (bukan keyring). Referensi hilang/rusak = provider di-skip dengan peringatan (fail-closed). Matikan paksa via `MINICODE_KEYSTORE_DISABLE=1`.

## Model & thinking effort

```
/model [cari]   → picker provider::model, bisa difilter
Enter           → pilih model (+ picker effort bila modelnya mendukung)
Esc             → batal total
```

Effort dapat diatur per model di `ProviderEntry.reasoningEfforts[modelId]`; nilai lama `ProviderEntry.reasoningEffort` tetap menjadi fallback provider-wide. Override model menang, dan memilih `default` menghapus override agar mewarisi fallback bila ada. CLI model manager dan Settings Desktop menampilkan pilihan yang didukung serta sumber jendela konteks bila tersedia.

**Default tanpa konfigurasi = omit** (tanpa param thinking): default bawaan tiap model sudah di-tune vendornya. Knob hanya dikirim ke keluarga terbukti, dalam bahasa native-nya: OpenAI reasoning (`o1`/`o3`/`o4`, `gpt-5`/`gpt-6` → `reasoning_effort`, level tervalidasi per model — pro = high saja); Claude ≤4.5 → budget `1024/2048/4096`; Claude ≥4.6/5 → adaptive + `output_config.effort`. Selain itu tak pernah dikirimi param thinking (DeepSeek, Gemini, Groq, Ollama, free-tier, custom). Untuk jalur OpenAI-compatible yang memakai effort, penolakan param (400/500) memicu satu retry tanpa param; penolakan deterministik diingat per provider::model selama proses dan dicatat di stderr. Picker effort hanya muncul untuk model yang mendukung. `detectAndSave` mempertahankan effort, dan mutasi ditulis ke file scope asal agar config lokal/global tidak terduplikasi.

Model override sekali jalan:

```bash
minicode --model providerId::modelName "prompt"
minicode --provider openai "prompt"
minicode models --match gemini
```

`MINICODE_PROVIDER_ORDER=openai,anthropic,deepseek` mengurutkan provider agnostik tanpa edit config.

## Pin eksplisit `provider::model` (kontrak)

Model berformat `providerId::modelName` = PIN: request hanya ke provider
itu — **tanpa fallback lintas provider dan tanpa substitusi diam-diam**.
Gagal = error jujur dari provider yang dipilih (limit/saldo/error server),
user memilih model lanjutannya sendiri via `/model`. Alasan: fallback
otomatis pernah melempar user dari model gratis ke model berbayar provider
lain (tagihan tak terduga). Model bare (tanpa `::`) tetap perilaku lama
(first-match + substitusi + fallback rate_limit/server/network).

## Build & router

Build provider terpusat di `src/providers/build.ts`. Router fallback untuk rate_limit/server/network (clone-error + base64 fix + retryAfter cap). Deteksi wire dari probe path `/responses` → hint `responses`; substring host hanya fallback. `max_tokens` default adapter Anthropic 8192 (provider lain mengikuti default endpoint-nya); stop `length` = peringatan eksplisit, bukan teks sunyi.

Responses API: `/v1/responses`, delta chaining via `previous_response_id` per model+prefix (otomatis reset saat kompaksi/rewind/perubahan cabang), `store:true`.

## Global vs lokal

| File | Lokasi | Catatan |
|---|---|---|
| Global | `~/.minicode/config.json` | Berlaku semua workspace |
| Lokal | `.minicode/config.json` | Per repo; **diabaikan secara default** — aktif dengan `--allow-local-config` / `MINICODE_ALLOW_LOCAL_CONFIG=1` |

Merge dengan **prioritas lokal menang**. Mutasi (add/update provider, MCP, LSP) ditulis ke file scope asal — bukan hasil merge — agar tidak duplikat/shadowing. Semua tulis file config atomik (tmp+rename randomUUID) + chmod 600.

**Kenapa lokal default-diabaikan:** `.minicode/config.json` sering ikut ter-commit; repo yang Anda clone bisa mendaftarkan MCP server atau menyedot prompt lewat config. Percayai hanya di workspace milik Anda.

## Kredensial tidak pernah di config lokal

Provider menerima API key langsung di config global atau referensi `keystore:<nama>`. Config lokal (di dalam repo) tidak pernah menyimpan secret mentah: key disimpan ke keystore OS dan yang ditulis hanya referensi `local-keystore:<token>`.

## Lokasi data

| Path | Isi |
|---|---|
| `~/.minicode/config.json` | Config global |
| `.minicode/config.json` | Config lokal (default diabaikan) |
| `.minicode/sessions.db` atau `~/.minicode/sessions.db` | Sessions SQLite (WAL, capped + busy-retry); lokasi dipilih oleh `resolveDbPath` berdasarkan keberadaan `.minicode/` workspace |
| `.minicode/vector.db` atau `~/.minicode/vector.db` | Index memory vector hybrid; memakai aturan lokasi database yang sama dengan sessions |
| `.minicode/tasks.db` | TaskGraph dan scheduler; selalu lokal pada workspace |
| `.minicode/repomap.json` | Cache repo-map (sig mtime) |
| `.minicode/traces.jsonl` | Telemetry per run (prompt di-scrub) |
| `.minicode/step-traces.jsonl` | Trace keputusan tool (sumber `minicode stats`) |
| `.minicode/checkpoints/` | Manifest checkpoint (cap 20 terbaru) |
| `.minicode/todos/<id>.json` + `.minicode/plans/<id>.md` | Todo dan artefak rencana per sesi |
| `.minicode/.trash/` | Soft-delete `delete_file` (cap 100, gitignored) |
| `.minicode/MEMORY.md` + hierarki | File memory (global → lokal → root) |

Override home untuk semua DB lokal/global: `MINICODE_HOME` (terutama agar test hermetic di POSIX, di mana `homedir()` mengabaikan `$HOME`).

## Lanjut

- [Environment Variables](environment.md) — semua `MINICODE_*`.
- [Memory & Sessions](memory-sessions.md) — isi `vector.db`, sesi, checkpoint.
- [Policy & Sandbox](policy-sandbox.md) — kenapa tulis config selalu atomik + chmod 600.
