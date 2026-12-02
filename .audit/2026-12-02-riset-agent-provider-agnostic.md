# Riset: Bagaimana Agent Provider-Agnostic Mengatasi Masalah Tool/Provider

Tanggal: 2026-12-02
Metode: riset eksternal via You.com API + pembacaan dokumen/issue publik. Fokus: kontrak tool, normalisasi argumen, loop guard, capability model, dan image/vision.
Konteks: MiniCode `v0.53.2`, setelah R1–R10 + R2b. Dokumen ini menilai ulang rencana eksekusi berikutnya.

---

## 1. Ringkasan pelajaran

1. **Kontrak tool milik runtime, bukan provider.** OpenCode menegaskan schema tool adalah *shape runtime*; schema provider/AI SDK/MCP hanyalah proyeksi. Argumen model di-decode/validasi sebelum eksekusi (`InvalidArgumentsError`), bukan dibiarkan sampai permission/eksekusi.
2. **Normalisasi longgar di boundary, bukan schema longgar di mana-mana.** Cline memakai schema "Loose" + helper `validateWithZod`/`coerce_tool_args` untuk menormalkan input model yang tidak konsisten (termasuk JSON-string dan elemen array/objek) sebelum eksekusi.
3. **Capability metadata menentukan format.** Cline/Continue memilih format tool-call dan dukungan image berdasarkan metadata provider/model (`tool_use`, `image`, `vision`, batas token). Bukan asumsi global.
4. **Encoding image berbeda per provider.** Cline pernah gagal di Ollama karena mengirim `data:image/...;base64,` padahal Ollama butuh base64 mentah; MCP `ImageContent` juga butuh penanganan khusus. Satu jalur image tidak cukup.
5. **Loop guard harus provider-independent dan berbasis args ternormalisasi.** Guard eksternal (`agent-loop-guard`, issue flutter) memakai hitungan call identik (nama + args ternormalisasi) 4–6×, lalu memberi notice sintetis atau abort; ada opt-out untuk polling sah; near-duplicate/semantic similarity tidak diandalkan.
6. **Model non-function-calling tetap didukung.** OpenHands/LiteLLM menyediakan fallback untuk model tanpa native tool calling; MiniCode belum punya jalur ini.
7. **MCP butuh schema presisi + validasi boundary.** Schema MCP yang longgar mendorong argumen invalid; validasi harus di boundary tool, bukan di upstream.

---

## 2. Perbandingan pendekatan

| Aspek | OpenCode | Cline | Continue | OpenHands/Aider | MiniCode sekarang |
|---|---|---|---|---|---|
| Kontrak tool | Tool runtime + Effect schema; decode sebelum eksekusi | `AgentTool` + Zod loose schema + helper normalisasi | `ILLM` + tool-calling abstraction; capability detection | OpenHands: LiteLLM routing; Aider: edit format per model | Kernel `Tool` + strict JSON schema; validasi setelah permission |
| Argumen model aneh | `InvalidArgumentsError` (surface) | `coerce_tool_args`, JSON-string repair, nested coercion | Adapter menormalkan per provider | Model-specific edit/codec | Normalizer `command`→`cmd` di provider ingress; pesan `missing cmd` |
| Format tool-call | AI SDK/provider adapter | Dipilih dari metadata provider | Native/legacy per model | LiteLLM menyeragamkan | openai-compat/anthropic/responses |
| Loop guard | Internal agent loop | Internal loop + auto-approve | Internal | SDK guard/loop control | `NoProgressDetector` + R2b window |
| Image/vision | Content parts | Capability image + encoding provider | Capability `image` + adapter | Image support per model | R6 data URL + R10 `binary:true` openai-compat/anthropic |
| Model tanpa tool-call | — | — | Sebagian | **Ya** (LiteLLM/non-function-calling) | **Belum** |

Sumber utama:
- OpenCode internals: <https://jczhu.com/blog/opencode-tool-calling-internals/>
- Cline tool definitions: <https://deepwiki.com/cline/cline/4.6-tool-definitions-and-system-prompts>
- Continue LLM abstraction: <https://deepwiki.com/continuedev/continue/4.1-extension-architecture>
- Continue tool calling: <https://deepwiki.com/continuedev/continue/4.5-tool-calling>
- OpenHands SDK: <https://docs.openhands.dev/sdk/arch/overview> dan <https://arxiv.org/html/2511.03690v2>
- Aider edit formats: <https://aider.chat/docs/more/edit-formats.html>
- Loop guard: <https://github.com/OMD-123/agent-loop-guard>, <https://github.com/OsamaAnsar/agent-loopguard>
- Cline/Ollama image: <https://github.com/cline/cline/issues/10368>
- Cline/MCP ImageContent: <https://github.com/cline/cline/issues/1865>
- OpenCode invalid args: <https://github.com/anomalyco/opencode/issues/29142>, <https://github.com/anomalyco/opencode/issues/10813>
- Cline loose schema/coerce: <https://deepwiki.com/cline/cline/4.6-tool-definitions-and-system-prompts>, <https://github.com/NousResearch/hermes-agent/pull/52220>

---

## 3. Diagnosis ulang untuk MiniCode

### 3.1 R1 terlalu sempit
Normalizer sekarang hanya `command`→`cmd` di batas provider. OpenCode/Cline menunjukkan pola umum:
- decode argumen JSON-string,
- normalisasi tipe (array/object),
- alias nama field,
- validasi/decode **sebelum** permission/eksekusi.

**Rekomendasi revisi R1:** jadikan lapisan **scoped argument coercion**:
- tabel alias per tool (`command`→`cmd`; mungkin `file_path`→`path`, `old_string`→`oldString`),
- decode JSON-string untuk properti bertipe array/object (recursive, seperti `coerce_tool_args` Cline),
- jalankan **sebelum permission** agar pesan error akurat (`missing cmd`, bukan `empty command`),
- batasi hanya tool/schema yang dikenali; jangan menormalkan properti asing secara buta,
- log normalisasi (trace) agar terlihat.

### 3.2 Capability model belum ada
Cline/Continue memakai metadata model (`tool_use`, `image`, `vision`, batas token) untuk memilih format dan menolak image sebelum request. MiniCode punya `contextWindows`/`maxOutputTokens`, tetapi tidak ada `capabilities`.

**Rekomendasi revisi R10:** tambah `capabilities` per provider/model:
```ts
capabilities?: {
  toolUse?: boolean
  image?: boolean
  imageEncoding?: "data-url" | "base64"
  maxImageBytes?: number
  maxImageSide?: number
  maxImagePatches?: number
}
```
- Jika `image` false → `read_image` binary mengembalikan descriptor, jangan kirim image.
- Adapter image menghormati `imageEncoding` (OpenAI/Anthropic data URL; Ollama/mentah base64; MCP ImageContent).
- Gunakan `maxImagePatches`/`maxImageSide` (OpenAI 30k/32px, Anthropic 8000) untuk guard R10.
- Default aman: data URL + cap 1 MB; capability tak dikenal = jangan kirim binary.

### 3.3 Loop guard belum memberi notice/abort eksplisit
Guard eksternal menekankan:
- hitung call identik **nama + args ternormalisasi**,
- 4–6× → notice sintetis atau abort,
- opt-out untuk polling sah,
- jangan andalkan semantic similarity.

R2/R2b kita sudah memblokir gate denial; tambahan yang layak:
- **R2c:** setelah blok R2b aktif, suntikkan notice satu kali ke model (“you are repeating a denied call; change approach”) dan/atau abort turn dengan error jujur setelah N blok. Saat ini `isBlocked` hanya menolak call berikutnya.
- Opt-out env per sesi (`MINICODE_LOOP_GUARD_OFF=1`) untuk operator yang sengaja polling.
- Tetap berbasis `tool+args`/`tool+headline` ternormalisasi; jangan semantik.

### 3.4 Image/vision belum provider-complete
Cline menunjukkan dua jebakan:
- data URL vs base64 mentah (Ollama),
- MCP `ImageContent` tidak dikenali (issue #1865).

R10 phase 1 hanya openai-compat/anthropic. **Rekomendasi:**
- tambah adapter encoding per provider (minimal data-url vs base64),
- dukung MCP `ImageContent` (jika server mengirim image) → content part,
- jika model tak punya capability image, jangan kirim; descriptor + saran `read_image` ulang/OCR.

### 3.5 Model non-function-calling belum ada
OpenHands/LiteLLM mendukung fallback untuk model tanpa native tool calling. MiniCode mengandalkan native tool-call. **Rekomendasi jangka panjang (R12):** fallback text/JSON protocol untuk model non-function-calling; jangan dicampur R1–R10.

---

## 4. Revisi rencana eksekusi

| Rencana lama | Revisi dari riset |
|---|---|
| R1 alias `command` di skema | **R1b: scoped `coerceToolArgs`** + alias table + JSON-string/nested coercion + decode sebelum permission; alias skema menjadi fallback non-sesi |
| R2b window gate-denial | **R2c:** notice sintetis/abort setelah blok berulang + opt-out env |
| R10 blob store + binary | **R10b:** capability catalog + encoding adapter (`data-url`/`base64`) + MCP ImageContent + vision check |
| R9 recap | Tetap; tidak berubah |
| R7 early microcompact | Tetap; gunakan tokenizer/capability per model untuk benchmark |
| R8 integration test | Tetap; helper trace |

### Urutan eksekusi yang disarankan (revisi)
1. **R8** — test-only.
2. **R9** — recap satu alasan.
3. **R1b** — coercion generik + alias skema (gabung R1).
4. **R2c** — notice/abort + opt-out (setelah R2b).
5. **R7** — opt-in benchmark.
6. **R10b** — capability + encoding + sidecar blob store.
7. **R12** — fallback non-function-calling (roadmap, bukan rilis kecil).

---

## 5. Risiko tambahan dari pendekatan lain

| Risiko | Contoh | Mitigasi |
|---|---|---|
| Coercion menutupi error model | Cline loose schema | Scope per tool/schema; log; jangan ubah tipe yang tidak jelas; test negative |
| Capability metadata salah | Cline/Ollama image | Backend result = source of truth; fallback descriptor; test kecil |
| Guard false-positive | polling sah | Opt-out per call/sesi; hitung args; window kecil |
| Image encoding salah | data URL vs base64 | Adapter per provider; test wire |
| MCP ImageContent | Cline #1865 | Dukung content part + test server |
| Blob store/GC | CAS orphan | Ref + sweep; test branch/delete |

---

## 6. Kesimpulan

MiniCode sudah sejalan dengan arah industri:
- kontrak tool internal,
- normalisasi di boundary,
- guard anti-loop,
- adapter provider,
- image phase 1.

Yang masih tertinggal dibanding OpenCode/Cline/Continue:
1. **Coercion/validasi generik sebelum permission**, bukan hanya alias `command`.
2. **Capability model** (tool/image/encoding) untuk memilih format dan menolak image sebelum request.
3. **Image encoding matrix + MCP ImageContent**.
4. **Notice/abort loop guard** dan opt-out polling.
5. **Fallback model non-function-calling**.

Rencana eksekusi direvisi di `.audit/2026-12-02-rencana-eksekusi-rekomendasi.md` (lihat §0.2/§3.1/§5).
