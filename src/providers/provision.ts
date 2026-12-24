// Provisioning provider: deteksi model, simpan/hapus/sinkron entri provider.
// Dipisah dari src/config.ts supaya lapisan config murni IO (baca/tulis/validasi
// berkas) dan tidak bergantung ke providers/ — arah dependensi jadi satu arah:
// providers → config.

import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import {
  type ContextWindowSource,
  globalConfigPath,
  LOCAL,
  loadConfig,
  type MinicodeConfig,
  normalizeConfig,
  type ProviderEntry,
  parseJsonFile,
  updateConfigAtomic,
  withConfigLock,
  writeConfigAtomic,
} from "../config.ts"
import { getSecret, setSecret } from "../lib/keystore.ts"
import { clearDetectCache, type DetectResult, detectModels } from "./detect.ts"

/**
 * Selesaikan apiKey untuk deteksi model: referensi `keystore:<nama>` menjadi
 * secret OS, sisanya lewat apa adanya. Return null bila entri keystore
 * hilang/tak terbaca — pemanggil harus mencatat failed yang actionable,
 * JANGAN mengirim literal "keystore:..." sebagai Bearer (401 diam-diam).
 */
export async function resolveDetectApiKey(apiKey: string): Promise<string | null> {
  if (apiKey.startsWith("local-keystore:")) {
    return getSecret(`local-keystore-${apiKey.slice("local-keystore:".length)}`).catch(() => null)
  }
  if (!apiKey.startsWith("keystore:")) return apiKey
  return getSecret(apiKey.slice("keystore:".length)).catch(() => null)
}

export async function saveProvider(
  entry: ProviderEntry,
  opts: { global?: boolean; cwd?: string } = {},
) {
  if (!entry.id || !entry.baseUrl || !entry.apiKey)
    throw new Error("provider id/baseUrl/apiKey required")
  // Config lokal berada DI DALAM repo dan bisa ikut ter-commit. Jangan pernah
  // menulis secret mentah ke sana: simpan ke keystore dan tulis referensi.
  // Config global tetap boleh memuat key langsung (kompatibilitas lama).
  let stored = entry
  const alreadyStored =
    entry.apiKey.startsWith("keystore:") || entry.apiKey.startsWith("local-keystore:")
  if (opts.global !== true && !alreadyStored) {
    // Token acak, bukan nama provider: config repo hanya bisa menunjuk secret
    // yang dibuat untuknya, sehingga tidak bisa meminjam credential global
    // lain lewat tebakan `keystore:<nama>`. buildProviderList/rag hanya
    // mengizinkan prefix `local-keystore:` dari config lokal.
    const token = randomUUID()
    const backend = await setSecret(`local-keystore-${token}`, entry.apiKey)
    if (!backend) {
      throw new Error(
        "local provider key tidak bisa disimpan ke keystore; gunakan --global atau simpan manual sebagai local-keystore:<token>",
      )
    }
    stored = { ...entry, apiKey: `local-keystore:${token}` }
  }
  // Entri baru menang mutlak agar perintah `auto` bisa menghapus kunci jendela sebelumnya.
  return updateConfigAtomic(opts, (cfg) => {
    // Runtime memakai entri TERAKHIR untuk id duplikat; update harus mengikuti
    // presedensi yang sama, bukan menimpa entri pertama yang tak lagi dipakai.
    const idx = cfg.providers.map((p) => p.id).lastIndexOf(stored.id)
    if (idx >= 0) cfg.providers[idx] = { ...stored }
    else cfg.providers.push(stored)
  })
}

// 5.1 — id ramah: pakai id eksplisit bila ada, atau slug baseUrl; dedupe
// dengan indeks numerik, BUKAN hash acak.
export function deriveProviderId(baseUrl: string, existingIds: string[], id?: string): string {
  let baseId: string
  if (id) {
    baseId = id
  } else {
    const norm = baseUrl.replace(/\/+$/, "")
    baseId =
      norm
        .replace(/\/v1$/i, "") // OpenAI-compatible gateways: buang akhiran /v1
        .replace(/https?:\/\//, "")
        .replace(/[^a-z0-9]/gi, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 24) || "gateway"
  }
  let uniqId = baseId.slice(0, 30)
  if (!id) {
    let n = 2
    while (existingIds.includes(uniqId)) {
      uniqId = `${baseId}-${n}`.slice(0, 30)
      n++
    }
  }
  return uniqId
}

/**
 * Gabungkan metadata kapasitas yang DITEMUKAN endpoint ke entri provider.
 *
 * Aturan presedensi (alasannya sama dengan `resolveContextWindow`):
 * - Nilai ber-`source: "user"` milik operator TIDAK PERNAH ditimpa. Config lama
 *   tanpa catatan asal diperlakukan `user` supaya perilaku tidak berubah diam-diam.
 * - Nilai `endpoint`/`probe` boleh diperbarui oleh deteksi berikutnya — endpoint
 *   yang dipanggil hari ini lebih tahu daripada hasil deteksi kemarin.
 * - Model yang hilang dari `/models` (sudah tak ada) dibuang agar config tidak
 *   mengumpulkan nilai basi untuk model yang tak bisa dipakai lagi.
 *
 * Diekspor untuk test: ini satu-satunya tempat yang menentukan "siapa menang".
 */
export function mergeDiscoveredCapacity(
  previous: ProviderEntry | undefined,
  detected: DetectResult,
): Pick<
  ProviderEntry,
  "contextWindows" | "contextWindowSources" | "maxOutputTokens" | "enablePromptCaching"
> {
  const metadata = detected.modelMetadata
  if (!metadata || Object.keys(metadata).length === 0) return {}
  const prevWindows = previous?.contextWindows ?? {}
  const prevSources = previous?.contextWindowSources ?? {}
  const prevMaxOut = previous?.maxOutputTokens ?? {}
  const windows: Record<string, number> = {}
  const sources: Record<string, ContextWindowSource> = {}
  const maxOut: Record<string, number> = {}
  for (const [model, meta] of Object.entries(metadata)) {
    // Buang entri untuk model yang tak lagi ditawarkan endpoint (basi).
    // Model di luar metadata tetap dipertahankan dari config lama di bawah.
    const prevSource = prevSources[model]
    const userOwned =
      prevSource === undefined ? prevWindows[model] !== undefined : prevSource === "user"
    if (meta.contextLength !== undefined && !userOwned) {
      windows[model] = meta.contextLength
      sources[model] = "endpoint"
    }
    // Config tidak punya map sumber terpisah untuk maxOutputTokens; nilai yang
    // sudah ada dianggap milik operator/konfigurasi (sama seperti config lama
    // tanpa contextWindowSources), jadi endpoint hanya mengisi yang kosong.
    if (meta.maxOutputTokens !== undefined && prevMaxOut[model] === undefined) {
      maxOut[model] = meta.maxOutputTokens
    }
  }
  // Pertahankan yang tak dilaporkan endpoint kali ini (endpoint bisa parsial:
  // sebagian gateway hanya menyertakan kapasitas untuk model yang baru
  // ditambahkan). `live` hanya dipakai untuk membuang model yang endpoint
  // TIDAK menawarkan lagi — bukan untuk membuang nilai yang belum dilaporkan.
  const live = new Set(detected.models)
  // `*` adalah default provider-wide, bukan model. Filter `live` tak boleh
  // membuangnya saat metadata endpoint tiba — user values tidak boleh hilang.
  if (prevWindows["*"] !== undefined && windows["*"] === undefined) {
    windows["*"] = prevWindows["*"]
    sources["*"] = prevSources["*"] ?? "user"
  }
  if (prevMaxOut["*"] !== undefined && maxOut["*"] === undefined) {
    maxOut["*"] = prevMaxOut["*"]
  }
  for (const [model, tokens] of Object.entries(prevWindows)) {
    if (live.size > 0 && !live.has(model)) continue
    if (windows[model] === undefined) {
      windows[model] = tokens
      sources[model] = prevSources[model] ?? "user"
    }
  }
  for (const [model, tokens] of Object.entries(prevMaxOut)) {
    if (live.size > 0 && !live.has(model)) continue
    if (maxOut[model] === undefined) maxOut[model] = tokens
  }
  // Fase 7.1: satu model mendukung = provider mendukung; false bila semua menolak.
  // Preferensi explicit operator (`enablePromptCaching` sudah ada di config)
  // tidak ditimpa hasil deteksi endpoint.
  let caching: boolean | undefined
  if (previous?.enablePromptCaching === undefined) {
    for (const meta of Object.values(metadata)) {
      if (meta.promptCaching === true) {
        caching = true
        break
      }
      if (meta.promptCaching === false) caching ??= false
    }
  }

  return {
    ...(Object.keys(windows).length > 0 ? { contextWindows: windows } : {}),
    ...(Object.keys(sources).length > 0 ? { contextWindowSources: sources } : {}),
    ...(Object.keys(maxOut).length > 0 ? { maxOutputTokens: maxOut } : {}),
    ...(caching !== undefined ? { enablePromptCaching: caching } : {}),
  }
}

export async function detectAndSave(
  baseUrl: string,
  apiKey: string,
  id?: string,
  opts: {
    global?: boolean
    cwd?: string
    fallbackModels?: string[]
    allowLocal?: boolean
    signal?: AbortSignal
    /** Tolak endpoint yang tidak terjangkau jaringan (DNS/ECONNREFUSED/timeout)
     * alih-alih menyimpan daftar fallback diam-diam (dipakai wizard & /provider add). */
    rejectUnreachable?: boolean
  } = {},
): Promise<ProviderEntry> {
  // Fallback model dipakai bila provider tidak punya endpoint GET /models
  // (mis. Anthropic) atau deteksi gagal karena JARINGAN — agar wizard tetap
  // berhasil. Key SALAH (401/403) bukan alasan fallback: menyimpannya dengan
  // daftar palsu membuat auth gagal baru ketahuan saat inferensi.
  // Cache 30 menit juga dibuang dulu: retry add dengan key terkoreksi harus
  // re-fetch, bukan menyajikan daftar basi dari percobaan sebelumnya.
  clearDetectCache()
  if (opts.signal?.aborted) throw new DOMException("aborted", "AbortError")
  let detected: DetectResult
  try {
    detected = await detectModels(baseUrl, apiKey, opts.signal)
    if (opts.signal?.aborted) throw new DOMException("aborted", "AbortError")
    if (detected.models.length === 0 && !detected.authFailed && opts.fallbackModels?.length) {
      detected = {
        models: opts.fallbackModels,
        providerHint: detected.providerHint,
        authFailed: false,
      }
    }
  } catch (e) {
    if (opts.signal?.aborted || (e as { name?: string })?.name === "AbortError") {
      throw new DOMException("aborted", "AbortError")
    }
    if (opts.rejectUnreachable && e instanceof Error && e.message.startsWith("unreachable:")) {
      throw e
    }
    if (!opts.fallbackModels) throw e
    const hint = baseUrl.includes("anthropic")
      ? "anthropic"
      : baseUrl.includes("deepseek")
        ? "unknown"
        : "unknown"
    detected = {
      models: opts.fallbackModels,
      providerHint: hint as "openai" | "anthropic" | "responses" | "unknown",
      authFailed: false,
    }
  }
  // Key ditolak server (401/403): gagal keras dengan pesan actionable.
  // Menyimpan dengan fallback di sini = "Saved (3 models)" palsu yang baru
  // ketahuan saat inferensi — temuan audit yang sedang diperbaiki.
  if (detected.models.length === 0 && detected.authFailed) {
    throw new Error(
      `unauthorized: ${baseUrl} menolak API key (401/403) — periksa key, provider tidak disimpan`,
    )
  }
  // Endpoint tanpa model dan tanpa fallback = provider tak bisa dipakai.
  // Menyimpannya sebagai sukses membuat kegagalan baru terlihat saat inferensi.
  if (detected.models.length === 0) {
    throw new Error(
      `no models: ${baseUrl} tidak mengembalikan daftar model — provider tidak disimpan`,
    )
  }
  // dedup id: id ramah via preset/slug, tanpa hash acak (lihat deriveProviderId)
  const prevCfg = await loadConfig(opts.cwd, { allowLocal: opts.allowLocal })
  const existing = prevCfg.providers.map((p) => p.id)
  const uniqId = deriveProviderId(baseUrl, existing, id)
  // Pertahankan knob user (thinking effort) bila provider sudah ada — tanpa
  // ini tiap add/edit me-reset effort ke default diam-diam ("hilang").
  const previous = prevCfg.providers.find((p) => p.id === uniqId)
  const prevEffort = previous?.reasoningEffort
  // Kapasitas dari metadata endpoint (bila dilaporkan) diutamakan atas tebakan
  // statis, tapi tak pernah menimpa nilai `user` — lihat mergeDiscoveredCapacity.
  const capacity = mergeDiscoveredCapacity(previous, detected)
  const entry: ProviderEntry = {
    id: uniqId,
    baseUrl,
    apiKey,
    models: detected.models,
    providerHint: detected.providerHint,
    ...(previous?.contextWindows ? { contextWindows: previous.contextWindows } : {}),
    ...(previous?.contextWindowSources
      ? { contextWindowSources: previous.contextWindowSources }
      : {}),
    ...(previous?.maxOutputTokens ? { maxOutputTokens: previous.maxOutputTokens } : {}),
    ...(previous?.maxOutputTokensDefault !== undefined
      ? { maxOutputTokensDefault: previous.maxOutputTokensDefault }
      : {}),
    ...(previous?.enablePromptCaching !== undefined
      ? { enablePromptCaching: previous.enablePromptCaching }
      : {}),
    ...capacity,
    ...(prevEffort ? { reasoningEffort: prevEffort } : {}),
    // Map per-model juga milik user; jangan hilang saat re-detect.
    ...(previous?.reasoningEfforts ? { reasoningEfforts: previous.reasoningEfforts } : {}),
  }
  await saveProvider(entry, opts)
  return entry
}

export async function removeProvider(id: string, opts: { global?: boolean; cwd?: string } = {}) {
  return updateConfigAtomic(opts, (cfg) => {
    cfg.providers = cfg.providers.filter((p) => p.id !== id)
  })
}

// Re-detect models untuk provider yang ada (model baru otomatis tersinkron).
// Tidak menyentuh apiKey/baseUrl — hanya memperbarui daftar models.
// Membaca MERGED config (local prioritas atas global) dan menulis kembali ke
// KEDUA file tempat provider ternyata disimpan — mirip perilaku loadConfig,
// sehingga `/sync` bekerja walau provider disimpan di local (bukan global).
export interface SyncResult {
  updated: { id: string; from: number; to: number }[]
  /** Provider yang gagal total (network/timeout) — bedakan dari "tak ada
   * perubahan" agar /sync jujur. Catatan: 401/403 dari /models ditelan
   * detectModels sebagai "kosong" (Anthropic memang tak punya endpoint itu),
   * jadi daftar ini hanya untuk kegagalan transport dan keystore yang hilang
   * (keduanya butuh aksi operator), bukan vonis auth. */
  failed: { id: string; reason: string }[]
}

export async function refreshProviderModels(
  opts: { global?: boolean; cwd?: string; allowLocal?: boolean; signal?: AbortSignal } = {},
): Promise<SyncResult> {
  // /sync harus benar-benar re-fetch — tanpa ini detectModels menyajikan cache
  // 30 menit dan /sync menjadi no-op ("from == to") padahal provider punya
  // model baru.
  clearDetectCache()
  if (opts.signal?.aborted) throw new DOMException("aborted", "AbortError")
  const merged = await loadConfig(opts.cwd, { allowLocal: opts.allowLocal })
  const providers: ProviderEntry[] = merged.providers
  if (providers.length === 0 && (opts.global ?? true)) {
    // tidak ada provider di merge — coba file global secara eksplisit
    const g = await readFile(globalConfigPath(), "utf8")
      .then((raw) => normalizeConfig(JSON.parse(raw)).providers)
      .catch(() => [])
    providers.push(...g)
  }
  if (providers.length === 0) return { updated: [], failed: [] }

  const updated = new Map<string, ProviderEntry>()
  const failed: { id: string; reason: string }[] = []
  // Deteksi per provider paralel terbatas: tiap provider bisa butuh roundtrip
  // jaringan bertimeout; serial membuat /sync O(N x timeout). Hasil tetap
  // dirakit berurutan agar deterministik.
  const CONCURRENCY = 4
  type Outcome =
    | { kind: "updated"; id: string; entry: ProviderEntry }
    | { kind: "failed"; id: string; reason: string }
    | { kind: "skip" }
  const tasks = providers.map((p) => async (): Promise<Outcome> => {
    if (opts.signal?.aborted) throw new DOMException("aborted", "AbortError")
    if (!p.apiKey || !p.baseUrl) return { kind: "skip" }
    // Selesaikan referensi keystore SEBELUM deteksi (sama seperti
    // buildProviderListAsync): tanpa ini literal "keystore:..." terkirim
    // sebagai Bearer → 401 → [] → sync diam-diam no-op selamanya — tak masuk
    // updated maupun failed, dan daftar model tak pernah tersinkron.
    const apiKey = await resolveDetectApiKey(p.apiKey)
    if (opts.signal?.aborted) throw new DOMException("aborted", "AbortError")
    if (apiKey == null) {
      return {
        kind: "failed",
        id: p.id,
        reason: `keystore entry missing/unreadable — run: minicode config set-key ${p.id}`.slice(
          0,
          120,
        ),
      }
    }
    try {
      const detected = await detectModels(p.baseUrl, apiKey, opts.signal)
      if (opts.signal?.aborted) throw new DOMException("aborted", "AbortError")
      if (detected.models.length) {
        // Metadata kapasitas ikut disegarkan: gateway yang menambah/mengubah
        // model akan memperbarui jendela konteksnya tanpa user menyentuh apa pun.
        return {
          kind: "updated",
          id: p.id,
          entry: {
            ...p,
            models: detected.models,
            providerHint: detected.providerHint,
            ...mergeDiscoveredCapacity(p, detected),
          },
        }
      }
      if (detected.authFailed) {
        // Key ditolak (401/403): bedakan dari provider tanpa endpoint
        // (Anthropic-style, tetap diam) — operator harus periksa key-nya.
        return { kind: "failed", id: p.id, reason: "unauthorized (401/403) — periksa API key" }
      }
      return { kind: "skip" }
    } catch (e) {
      if (opts.signal?.aborted || (e as { name?: string })?.name === "AbortError") {
        throw new DOMException("aborted", "AbortError")
      }
      // provider offline/timeout — catat, jangan diam. Daftar lama dibiarkan.
      return {
        kind: "failed",
        id: p.id,
        reason: String((e as Error)?.message ?? e).slice(0, 120),
      }
    }
  })
  for (let i = 0; i < tasks.length; i += CONCURRENCY) {
    const chunk = tasks.slice(i, i + CONCURRENCY)
    const outcomes = await Promise.all(chunk.map((t) => t()))
    for (const o of outcomes) {
      if (o.kind === "updated") updated.set(o.id, o.entry)
      else if (o.kind === "failed") failed.push({ id: o.id, reason: o.reason })
    }
  }

  // Tulis kembali ke setiap file yang memuat provider yang diupdate — dalam
  // format yang sudah ada di file tersebut (global dan/atau local).
  const results: { id: string; from: number; to: number }[] = []
  // check existence via direct read attempt (no TOCTOU pre-check).
  // Berkas lokal hanya disentuh bila operator opt-in (default deny — /sync
  // tanpa flag tak boleh menghubungi endpoint repo tak dikenal).
  const paths = new Set<string>()
  const checkPaths = opts.allowLocal
    ? [globalConfigPath(), resolve(opts.cwd ?? process.cwd(), LOCAL)]
    : [globalConfigPath()]
  for (const p of checkPaths) {
    try {
      await readFile(p, "utf8")
      paths.add(p)
    } catch {}
  }
  for (const path of paths) {
    // Kunci per-file (audit #07): /sync + saveProvider paralel tanpa ini
    // last-wins dan menelan update satu sama lain.
    await withConfigLock(path, async () => {
      try {
        const cfg: MinicodeConfig = normalizeConfig(parseJsonFile(await readFile(path, "utf8")))
        let changed = false
        for (const p of cfg.providers) {
          const nu = updated.get(p.id)
          if (nu) {
            p.models = nu.models
            p.providerHint = nu.providerHint
            // Kapasitas hanya ditulis bila hasil merge memang punya isi — tanpa
            // guard ini provider tanpa metadata akan menghapus nilai lama.
            if (nu.contextWindows) p.contextWindows = nu.contextWindows
            if (nu.contextWindowSources) p.contextWindowSources = nu.contextWindowSources
            if (nu.maxOutputTokens) p.maxOutputTokens = nu.maxOutputTokens
            if (nu.enablePromptCaching !== undefined) p.enablePromptCaching = nu.enablePromptCaching
            changed = true
          }
        }
        if (changed) await writeConfigAtomic(path, cfg)
      } catch {
        // file corrupt/unreadable — lewati
      }
    })
  }
  for (const [id, nu] of updated) {
    const orig = providers.find((p) => p.id === id)!
    results.push({ id, from: orig.models.length, to: nu.models.length })
  }
  return { updated: results, failed }
}
