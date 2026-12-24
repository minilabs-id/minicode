# MCP & LSP

Sambungkan Minicode ke tool server eksternal (MCP) dan language server (LSP) untuk kemampuan di luar bawaan.

## MCP — dua transport

```bash
# stdio — server lokal yang di-spawn minicode
minicode config mcp add fs --command npx --args "-y,@modelcontextprotocol/server-filesystem,."

# Streamable HTTP — server remote (spec 2025-03-26, SSE juga ditangani)
minicode config mcp add ctx7 --url https://mcp.example.com/mcp --header "authorization=Bearer xxx"

# localhost butuh opt-in eksplisit (anti-SSRF)
minicode config mcp add lokal --url http://127.0.0.1:3000/mcp --allow-private
```

Setelah terdaftar, `mcp_list` menampilkan **tools, resources, prompts** sekaligus:

| Tool | Spec | Catatan |
|---|---|---|
| `mcp_list` | `tools/list` + `resources/list` + `prompts/list` | read-only, tidak di-gate |
| `mcp_call` | `tools/call` | di-gate |
| `mcp_read` | `resources/read` | di-gate (konten pihak ketiga = jalur prompt-injection). Biner diganti penanda ukuran |
| `mcp_prompt` | `prompts/get` | di-gate, server merender argumen |

Tool dinamis `serverId.toolName` otomatis muncul. `resources`/`prompts` opsional di spec: server "Method not found" tetap terhubung dengan tool utuh.

Keamanan HTTP: host privat ditolak kecuali `--allow-private` (penjaga sama dengan `web_fetch`: resolve DNS tanpa cache + tolak host privat). Redirect tidak diikuti. Ukuran dibatasi. Mekanisme pinning serupa dipakai `fetchPinnedUrl` untuk katalog harga: IP hasil resolve di-pin ke socket (resolve-once, DNS strict/noCache, host privat & redirect ditolak, cap 12 MiB). Balasan dicocokkan per request id. Header `Authorization` tidak masuk log.

Izin: tool MCP dinamis `serverId.toolName` wajib server terkonfigurasi/terotorisasi (tanpa wildcard auto-allow — proteksi supply-chain). Bila terdaftar, di `ASK` maupun `AUTO` modern ia langsung boleh tanpa prompt; yang tak dikenal/tak terkonfigurasi di-*deny* (bukan di-prompt). `mcp_call`/`mcp_read`/`mcp_prompt` adalah capability gated yang langsung boleh di ASK/AUTO selama tool-nya tersedia. Profil legacy `readonly`/`plan`/`allowlist` menolak.

Model kepercayaan: permission hanya kontrol *pemanggilan*. Capability di balik server (filesystem, network, proses, API) tak bisa diketahui statis — anggap setiap `mcp_call` external capability arbitrer. Respons JSON-RPC error yang diterima adalah kegagalan yang diketahui; putus koneksi, timeout, atau abort setelah request dikirim dapat berarti hasil dan efek remote tidak diketahui. Hasil yang diketahui membawa `outcome` opsional di `_meta.minicode`; transport yang tak pasti menjadi `timeout_unknown`. Periksa state remote sebelum mencoba ulang dan jangan ulangi operasi mutasi secara buta.

**Status koneksi terlihat.** Saat sesi mulai (TUI/Desktop), hasil tiap server yang dikonfigurasi tampil di transcript sebagai `[mcp] <id> connected via … (N tools)` atau `[mcp] <id> failed: <alasan> — check \`minicode config mcp list\` or \`minicode doctor\`` — tool MCP yang hilang punya penjelasan, bukan senyap. Kapan pun, ketik `/mcp` di TUI/CLI untuk melihat status per server (terhubung + jumlah tool, gagal + alasan, atau belum terhubung); di Desktop, hasil tiap server juga tampil saat sesi mulai di transcript.

Ekspos balik (stdio saja — tanpa mode HTTP, jadi tak ada permukaan jaringan):

```bash
minicode mcp serve                            # curated tools + permission aktif (mode auto: akses dasar penuh, hard-deny tetap)
minicode mcp serve --cwd <dir>                # workspace root (eksekusi + jurnal + cwd tool memakai root yang sama)
minicode mcp serve --allow-all                # profil legacy allow-all: tanpa prompt, jail workspace keras + bash-guard penuh
minicode mcp serve --all-tools                # termasuk delegate/memory/MCP internal (opt-in operator)
```

Semantik server mode: tiap `tools/call` lewat validateArgs kernel → permission (default mode `auto`; `--allow-all` memilih profil legacy `allow-all`) → eksekusi → jurnal mutasi (`mcp-server`) → respons. Argumen invalid ditolak sebelum eksekusi; error di-scrub; output di-cap + ditandai bila dipotong. ID request JSON-RPC dipakai untuk idempotency: duplikat konkuren dieksekusi sekali, retry id sama me-replay hasil (proses hidup) atau error eksplisit `already executed`/`failed`/`unknown` (lintas restart, dari bukti jurnal) — tak pernah eksekusi ulang buta. `notifications/cancelled` membatalkan request individual; maksimal 32 in-flight. Tanpa turn/session kernel: tak ada persistensi percakapan, checkpoint, atau undo untuk operasi server.

## LSP

```bash
minicode config lsp add .ts --command typescript-language-server --args --stdio
```

Setelah terdaftar: `lsp_diagnostics`, `lsp_definition`, `lsp_references`, `lsp_hover`, `lsp_symbols` (mendukung outline hierarkis `DocumentSymbol` maupun `SymbolInformation`), `lsp_workspace_symbols`, `lsp_rename`, `lsp_format`, `lsp_code_action` (sembilan tool). Diagnostics otomatis di `edit`/`write_file` bila server terkonfigurasi. Semua tool LSP memakai argumen `path` (v7.38 — dulu `file`).

Dalam `ASK`/`AUTO` + BUILD (`EXECUTE`), tool LSP menerima path absolut atau relatif `..` ke luar workspace. Saat path berada di luar root utama, resolver tetap memakai root utama untuk membuka server LSP; konfigurasi proyek luar mungkin tidak diterapkan.

- **Isolasi monorepo & akurasi cache:** instance LSP dipisahkan per `(ext, projectRoot)` dengan deteksi root terdekat (`package.json`, `tsconfig.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, dll.); `childId` memakai `"lsp:" + ext` di root utama dan `"lsp:" + ext + ":" + hash` pada sub-root. Pengiriman `didChange` menghapus diagnostik basi pada isi baru, query baca memakai `waitDiagsMs = 0`, dan bila server untuk ekstensi target tak tersedia seluruh tool posisi/file gagal fail-closed secara simetris.
- **Lifecycle & wire hiding:** `move_file` dan `delete_file` memicu `didClose` cleanup otomatis (serta mencatat peringatan `[dep-graph] warning:` bila masih diimpor modul lain). Saat tidak ada server LSP terkonfigurasi, kesembilan tool LSP disembunyikan otomatis dari schema wire model (`hiddenWireTools`) pada sesi utama, sub-agent `delegate_task`, scheduler otonom, dan `minicode mcp serve` (kecuali `--all-tools`).

`lsp_rename`, `lsp_format`, dan `lsp_code_action` dapat menulis workspace lewat jalur edit bersama `lsp-edit.ts` (WorkspaceEdit/TextEdit + atomic write). `lsp_rename` dan `lsp_code_action` (dry-run default) adalah **capability gated** seperti git-write (ASK/AUTO modern langsung boleh bila server tersedia; profil legacy `readonly`/`plan`/`allowlist` menolak); `lsp_format` menerapkan edit secara default seperti `write_file` (`apply:false` untuk dry-run). Argumennya: `path` + `symbol` (atau `line`/`character` 0-based) + `newName`. Fail-closed bila tak ada server terkonfigurasi, server tak mengembalikan WorkspaceEdit / edit kosong, `newName` kosong/terlalu panjang/berkarakter terlarang, terlalu banyak edit, edit saling overlap, atau target menyasar owned-state / di luar jail.

Bila LSP tidak jalan: pastikan server terinstall dan command benar (jalankan `minicode doctor` untuk cek kesiapan `lsp`). Tanpa LSP aktif, pemetaan dependensi statis tetap berjalan lewat tool `dep_graph` (`src/repo/dep-graph.ts`), dan repo-map regex tetap tersedia sebagai fallback (`MINICODE_REPOMAP=regex`).
