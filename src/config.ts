import { existsSync, statSync } from "node:fs"
import { mkdir, readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { atomicWriteText } from "./lib/atomic-write.ts"
import { homeDir } from "./lib/db-path.ts"
import {
  isValidContextWindowValue,
  parseContextWindowInput,
} from "./policy/context-window-presets.ts"

/**
 * Parser JSON file config/state — membuang BOM UTF-8 di awal sebelum parse.
 *
 * Kenapa: editor Windows (Notepad) dan Windows PowerShell 5.1 `Set-Content`
 * menulis BOM (EF BB BF) secara default. `JSON.parse` menolaknya sebagai
 * `Unrecognized token '\uFEFF'`, sehingga `updateConfigAtomic` mengira config
 * CORRUPT — dibackup ke `.corrupt.*` dan setup wizard gagal menyimpan API key
 * (laporan pemilik 2026-11-20). Config yang ditulis Minicode sendiri TANPA BOM,
 * tapi file dari luar sah dibaca. BOM dibuang HANYA di awal, bukan di tengah.
 */
export function parseJsonFile(raw: string): unknown {
  return JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw)
}

// In-process lock per path untuk mencegah lost-update saat Pool(3) sub-agent
// menulis config yang sama secara paralel. Untuk lintas proses, atomicWriteText
// sudah cegah torn write, tapi tanpa CAS tetap last-wins; lock ini menutup
// kasus 99% (same-process) dengan biaya nol.
const configLocks = new Map<string, Promise<void>>()

// Diekspor agar provisioning (saveProvider/remove/refresh) memakai kunci yang
// SAMA dengan saveMcpServer/saveLspServer — tanpa ini dua penulis paralel
// (sesi utama + sub-agen Pool) baca-modifikasi-tulis tanpa lock dan last-wins
// menelan entri lain (reproducer audit #07: 8× saveProvider paralel → 1 selamat).
export async function withConfigLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const prev = configLocks.get(path) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((res) => (release = res))
  // Yang DISIMPAN harus rantai yang sama dengan yang dibandingkan di finally.
  // Dulu map menyimpan `prev.then(() => next)` sementara finally membandingkan
  // dengan `next` — tak pernah sama, sehingga entri map tidak pernah dihapus
  // dan rantai promise tumbuh per penulisan config.
  const tail = prev.then(() => gate)
  configLocks.set(path, tail)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (configLocks.get(path) === tail) configLocks.delete(path)
  }
}

/** Asal nilai jendela konteks. `user` = operator menetapkan sendiri (presedensi
 * tertinggi, tak pernah ditimpa otomatis); `endpoint` = dibaca dari metadata
 * `/models` endpoint yang dipakai; `probe` = hasil eskalasi adaptif terverifikasi;
 * `public-directory` = katalog publik (cache); `static-table` = tabel bawaan. */
export type ContextWindowSource =
  | "user"
  | "endpoint"
  | "probe"
  | "public-directory"
  | "static-table"

export interface ProviderEntry {
  id: string
  baseUrl: string
  /** API key. Wajib: provider tanpa kunci tidak dibangun saat runtime. */
  apiKey: string
  models: string[]
  /** Context window tokens by exact model id; `*` is a provider-wide fallback.
   * Values may be operator-supplied or discovered from the endpoint's `/models`
   * metadata. Gateways often expose aliases whose real capacity is invisible
   * otherwise, so an exact value from the endpoint in use wins over any catalog. */
  contextWindows?: Record<string, number>
  /** Asal tiap nilai `contextWindows`, per model id. Dipakai untuk presedensi:
   * nilai `user` tak boleh ditimpa otomatis oleh endpoint/sync, sedangkan nilai
   * `endpoint` boleh diperbarui dan kalah dari nilai eksak yang lebih baru.
   * Entri tanpa catatan diperlakukan sebagai `user` (kompatibel ke belakang:
   * config lama tanpa field ini dianggap niat operator). */
  contextWindowSources?: Record<string, ContextWindowSource>
  /** Batas output per model id (`max_output_tokens`) bila endpoint melaporkan.
   * Dipakai sebagai reserve output proporsional; tanpa ini reserve memakai
   * default 20k. */
  maxOutputTokens?: Record<string, number>
  /** Alias lama/global untuk batas output berlaku ke semua model provider. */
  maxOutputTokensDefault?: number
  /** Cache dari metadata endpoint (Fase 7.1); `undefined` = default aktif. */
  enablePromptCaching?: boolean
  providerHint?: string
  /** Knob generik reasoning effort — dipetakan per-wire (openai reasoning_effort, anthropic thinking, gemini). */
  reasoningEffort?: "low" | "medium" | "high"
  /** Override reasoning effort per model; nilai lama `reasoningEffort` menjadi fallback. */
  reasoningEfforts?: Record<string, "low" | "medium" | "high">
}

export interface McpServerEntry {
  id: string
  /** stdio: perintah yang di-spawn. Kosong bila memakai `url` (HTTP). */
  command?: string
  args?: string[]
  env?: Record<string, string>
  /** Streamable HTTP / SSE endpoint. Bila diisi, `command` diabaikan. */
  url?: string
  /** Header tambahan untuk transport HTTP (mis. Authorization). */
  headers?: Record<string, string>
  /** Izinkan endpoint di host privat (server MCP lokal). Default: tolak (anti-SSRF). */
  allowPrivateHost?: boolean
}

export interface LspServerEntry {
  ext: string // ".ts"
  command: string
  args: string[]
  env?: Record<string, string>
}

export interface MinicodeConfig {
  providers: ProviderEntry[]
  mcpServers?: McpServerEntry[]
  lspServers?: LspServerEntry[]
  verifyCommand?: string
  /**
   * Rangkaian perintah verify (aditif). Bentuk: `string[]` atau
   * `{id, run, timeoutMs?, parser?}[]`. Dinormalisasi di cli/setup.ts agar
   * config tetap murni IO.
   */
  verifyCommands?: unknown
  /** `fail-fast` (default): berhenti di kegagalan pertama; `always`: jalankan semua. */
  verifyMode?: string
  bashAllowlist?: string[]
  /** Profil ketahanan jaringan (`standard` | `resilient` | `patient`). */
  networkProfile?: "standard" | "resilient" | "patient"
}

// Diekspor agar lapisan provisioning (src/providers/provision.ts) membaca dan
// menulis berkas config yang sama tanpa menduplikasi path/normalisasi.
// FUNGSI bukan const: path dibaca tiap panggil agar hormat MINICODE_HOME yang
// diset belakangan (test hermetic, CI hermetic via env) — konsisten dengan
// DB/secrets lewat homeDir(). Const beku-saat-import membuat override env
// tak berpengaruh (dulu provider "bocor" ke home asli saat MINICODE_HOME set).
export function globalConfigPath(): string {
  return join(homeDir(), ".minicode", "config.json")
}
export const LOCAL = ".minicode/config.json"

/** Path absolut config lokal untuk cwd — untuk status/doctor tanpa membacanya. */
export function localConfigPath(cwd: string): string {
  return resolve(cwd, LOCAL)
}

/** Status satu-baris saat operator mengaktifkan local config; undefined bila
 * tak ada efek (flag mati atau berkas tak ada) agar CLI tidak berbohong. */
export function localConfigNotice(cwd: string, allowLocal: boolean): string | undefined {
  if (!allowLocal) return undefined
  const p = localConfigPath(cwd)
  if (!existsSync(p)) return undefined
  return `[config] local config enabled: ${p}`
}

const VALID_CONTEXT_SOURCES: readonly ContextWindowSource[] = [
  "user",
  "endpoint",
  "probe",
  "public-directory",
  "static-table",
]

/** Peta token-positif per model — dipakai untuk `contextWindows` dan
 * `maxOutputTokens` supaya validasi keduanya tak bisa berbeda diam-diam. */
function normalizeTokenMap(
  raw: unknown,
  opts: { allowStar: boolean },
): Record<string, number> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const out: Record<string, number> = {}
  for (const [model, tokens] of Object.entries(raw as Record<string, unknown>)) {
    const keyOk = opts.allowStar ? model === "*" || model.length > 0 : model.length > 0
    if (
      keyOk &&
      typeof tokens === "number" &&
      Number.isSafeInteger(tokens) &&
      tokens > 0 &&
      tokens <= 20_000_000
    ) {
      out[model] = tokens
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** Field kapasitas tambahan (`contextWindowSources`, `maxOutputTokens`) — dipisah
 * agar `normalizeConfig` tetap terbaca dan asalnya tak bisa hilang diam-diam:
 * asal hanya dipertahankan untuk model yang punya nilai jendela, sisa asing
 * dibuang supaya config tidak menumpuk sampah dari versi lama. */
function normalizeCapacityExtras(
  p: ProviderEntry,
  contextWindows: Record<string, number> | undefined,
): Pick<ProviderEntry, "contextWindowSources" | "maxOutputTokens" | "maxOutputTokensDefault"> {
  const extras: Pick<
    ProviderEntry,
    "contextWindowSources" | "maxOutputTokens" | "maxOutputTokensDefault"
  > = {}
  const rawSources = (p as { contextWindowSources?: unknown }).contextWindowSources
  if (rawSources && typeof rawSources === "object" && !Array.isArray(rawSources)) {
    const sources: Record<string, ContextWindowSource> = {}
    for (const [model, value] of Object.entries(rawSources as Record<string, unknown>)) {
      if (
        typeof value === "string" &&
        (VALID_CONTEXT_SOURCES as readonly string[]).includes(value) &&
        contextWindows?.[model] !== undefined
      ) {
        sources[model] = value as ContextWindowSource
      }
    }
    if (Object.keys(sources).length > 0) extras.contextWindowSources = sources
  }
  const maxOut = normalizeTokenMap((p as { maxOutputTokens?: unknown }).maxOutputTokens, {
    allowStar: false,
  })
  if (maxOut) extras.maxOutputTokens = maxOut
  const maxOutDefault = (p as { maxOutputTokensDefault?: unknown }).maxOutputTokensDefault
  if (
    typeof maxOutDefault === "number" &&
    Number.isSafeInteger(maxOutDefault) &&
    maxOutDefault > 0 &&
    maxOutDefault <= 20_000_000
  ) {
    extras.maxOutputTokensDefault = maxOutDefault
  }
  return extras
}

export function normalizeConfig(raw: unknown): MinicodeConfig {
  const cfg = raw as Record<string, unknown>
  const providers = Array.isArray(cfg?.providers)
    ? (cfg.providers as ProviderEntry[])
        .filter((p) => p && typeof p.id === "string" && typeof p.baseUrl === "string")
        .map((p) => {
          const source = (p as { contextWindows?: unknown }).contextWindows
          const validContextWindows: Record<string, number> = {}
          if (source && typeof source === "object" && !Array.isArray(source)) {
            for (const [model, tokens] of Object.entries(source as Record<string, unknown>)) {
              if (model !== "*" && model.length === 0) continue
              // Nilai boleh ANGKA atau STRING preset (`"128k"`, `"1M"`,
              // `"1024x1024"`). String diterima karena itulah yang ditulis
              // pengguna/perintah `minicode model context-window` untuk model
              // yang providernya tidak melaporkan kapasitas; memaksa JSON
              // berisi angka mentah membuat satu salah ketik menghasilkan
              // jendela yang salah tanpa penjelasan. `"auto"` = hapus nilai.
              if (typeof tokens === "number") {
                if (isValidContextWindowValue(tokens)) validContextWindows[model] = tokens
                continue
              }
              if (typeof tokens === "string") {
                const parsed = parseContextWindowInput(tokens)
                if (parsed !== undefined && isValidContextWindowValue(parsed))
                  validContextWindows[model] = parsed
              }
            }
          }
          const contextWindows =
            Object.keys(validContextWindows).length > 0 ? validContextWindows : undefined
          const models = Array.isArray(p.models)
            ? p.models.filter((m): m is string => typeof m === "string" && m.length > 0)
            : []
          const rawEfforts = (p as { reasoningEfforts?: unknown }).reasoningEfforts
          const reasoningEfforts: Record<string, "low" | "medium" | "high"> = {}
          if (rawEfforts && typeof rawEfforts === "object" && !Array.isArray(rawEfforts)) {
            for (const [model, effort] of Object.entries(rawEfforts as Record<string, unknown>)) {
              if (model && (effort === "low" || effort === "medium" || effort === "high")) {
                reasoningEfforts[model] = effort
              }
            }
          }
          return {
            ...p,
            models,
            reasoningEfforts:
              Object.keys(reasoningEfforts).length > 0 ? reasoningEfforts : undefined,
            contextWindows:
              contextWindows && Object.keys(contextWindows).length > 0 ? contextWindows : undefined,
            ...normalizeCapacityExtras(p, contextWindows),
          }
        })
    : []
  // Server MCP sah bila punya `command` (stdio) ATAU `url` (HTTP). Entri tanpa
  // keduanya dibuang di sini supaya kegagalan tampak saat config dibaca, bukan
  // sebagai error misterius saat connect.
  const mcpServers = Array.isArray(cfg?.mcpServers)
    ? (cfg.mcpServers as McpServerEntry[]).filter(
        (m) =>
          m &&
          typeof m.id === "string" &&
          (typeof m.command === "string" || typeof m.url === "string"),
      )
    : undefined
  const lspServers = Array.isArray(cfg?.lspServers)
    ? (cfg.lspServers as LspServerEntry[]).filter(
        (l) => l && typeof l.ext === "string" && typeof l.command === "string",
      )
    : undefined
  const verifyCommand =
    typeof cfg?.verifyCommand === "string" ? (cfg.verifyCommand as string) : undefined
  const verifyCommands = (cfg as { verifyCommands?: unknown } | null | undefined)?.verifyCommands
  const rawVerifyMode = (cfg as { verifyMode?: unknown } | null | undefined)?.verifyMode
  const verifyMode = typeof rawVerifyMode === "string" ? rawVerifyMode : undefined
  const bashAllowlist = Array.isArray(cfg?.bashAllowlist)
    ? (cfg.bashAllowlist as string[]).filter((s) => typeof s === "string")
    : undefined
  const rawProfile = (cfg as { networkProfile?: unknown } | null | undefined)?.networkProfile
  const networkProfile =
    rawProfile === "standard" || rawProfile === "resilient" || rawProfile === "patient"
      ? rawProfile
      : undefined
  return {
    providers,
    ...(mcpServers ? { mcpServers } : {}),
    ...(lspServers ? { lspServers } : {}),
    ...(verifyCommand ? { verifyCommand } : {}),
    ...(verifyCommands !== undefined ? { verifyCommands } : {}),
    ...(verifyMode ? { verifyMode } : {}),
    ...(bashAllowlist ? { bashAllowlist } : {}),
    ...(networkProfile ? { networkProfile } : {}),
  }
}

export async function writeConfigAtomic(path: string, cfg: MinicodeConfig): Promise<void> {
  await atomicWriteText(path, JSON.stringify(cfg, null, 2))
}

/** Baca `.minicode/config.json` lokal SAJA tanpa merge global. */
async function loadLocalConfigOnly(cwd = process.cwd()): Promise<MinicodeConfig> {
  try {
    const localPath = resolve(cwd, LOCAL)
    const raw = await readFile(localPath, "utf8")
    return normalizeConfig(parseJsonFile(raw))
  } catch (e) {
    // SyntaxError selalu ribut; error baca non-ENOENT (EACCES/…) ribut juga —
    // reset diam-diam membuat override lokal "hilang" tanpa jejak.
    const code = (e as NodeJS.ErrnoException)?.code
    if (e instanceof SyntaxError)
      process.stderr.write(
        `[config] invalid JSON in ${resolve(cwd, LOCAL)}: ${(e as Error).message}\n`,
      )
    else if (code !== "ENOENT")
      process.stderr.write(
        `[config] cannot read ${resolve(cwd, LOCAL)} (${code ?? "error"}) — ignoring local\n`,
      )
    return { providers: [] }
  }
}

export async function hasProviderInLocalConfig(
  providerId: string,
  cwd = process.cwd(),
): Promise<boolean> {
  const localCfg = await loadLocalConfigOnly(cwd)
  return localCfg.providers.some((p) => p.id === providerId)
}

// Provenance in-memory untuk provider yang berasal dari `.minicode/config.json`
// repo lokal. Dipakai buildProviderListAsync untuk menolak peminjaman keystore
// OS global oleh baseUrl yang ditentukan repo.
const localConfigProviders = new WeakSet<ProviderEntry>()

export function isLocalConfigProvider(p: ProviderEntry): boolean {
  return localConfigProviders.has(p)
}

// Cache hasil loadConfig dengan stamp mtime+size file config: loadConfig
// dipanggil berulang oleh provider-layer/provision tanpa perubahan file.
interface ConfigCacheEntry {
  stamp: string
  value: MinicodeConfig
}
const configLoadCache = new Map<string, ConfigCacheEntry>()

function configFileStamp(path: string): string {
  try {
    const st = statSync(path)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return "none"
  }
}

export async function loadConfig(
  cwd = process.cwd(),
  opts: { allowLocal?: boolean } = {},
): Promise<MinicodeConfig> {
  const localPath = resolve(cwd, LOCAL)
  const stamp = `${configFileStamp(globalConfigPath())}|${opts.allowLocal ? configFileStamp(localPath) : "-"}`
  const cacheKey = `${cwd}|${opts.allowLocal ? 1 : 0}`
  const cached = configLoadCache.get(cacheKey)
  if (cached && cached.stamp === stamp) return cached.value
  const value = await loadConfigUncached(cwd, opts)
  if (configLoadCache.size >= 64) {
    const oldest = configLoadCache.keys().next().value
    if (oldest !== undefined) configLoadCache.delete(oldest)
  }
  configLoadCache.set(cacheKey, { stamp, value })
  return value
}

async function loadConfigUncached(
  cwd = process.cwd(),
  opts: { allowLocal?: boolean } = {},
): Promise<MinicodeConfig> {
  let globalCfg: MinicodeConfig = { providers: [] }
  let localCfg: MinicodeConfig = { providers: [] }
  try {
    const raw = await readFile(globalConfigPath(), "utf8")
    globalCfg = normalizeConfig(parseJsonFile(raw))
  } catch (e) {
    // ENOENT (belum ada file) = mulai kosong, diam. Error LAIN (EACCES,
    // EISDIR, …) dulu ditelan menjadi "no providers" sehingga user menambah
    // duplikat tanpa tahu config globalnya tak terbaca — beri tahu.
    const code = (e as NodeJS.ErrnoException)?.code
    if (e instanceof SyntaxError)
      process.stderr.write(`[config] invalid JSON in ${globalConfigPath()}: ${e.message}\n`)
    else if (code !== "ENOENT")
      process.stderr.write(
        `[config] cannot read ${globalConfigPath()} (${code ?? "error"}) — starting empty\n`,
      )
  }
  // Local `.minicode/config.json` adalah input repo tak terpercaya (audit #07
  // P0: mcpServers langsung di-spawn, baseUrl jahat menyedot prompt,
  // verifyCommand dieksekusi). Ia HANYA dibaca bila operator opt-in eksplisit
  // (--allow-local-config / MINICODE_ALLOW_LOCAL_CONFIG=1); default = global
  // saja (fail-closed). Tulis eksplisit (--local) tak terpengaruh.
  if (opts.allowLocal) {
    localCfg = await loadLocalConfigOnly(cwd)
    for (const p of localCfg.providers) localConfigProviders.add(p)
  }
  // generic merge helper — deduplicate DRY
  function mergeByKey<T>(global: T[], local: T[], keyFn: (v: T) => string): T[] {
    const map = new Map<string, T>()
    for (const v of global) map.set(keyFn(v), v)
    for (const v of local) {
      const k = keyFn(v)
      // Override lokal MENGGANTI nilai di posisi global, bukan pindah ke
      // akhir: JS Map.set pada key lama mempertahankan urutan. Dulu
      // delete-then-set memindahkan provider ter-override ke ujung sehingga
      // providers[0] (default model sesi) berganti diam-diam tiap ada
      // override lokal ("default flip").
      map.set(k, v)
    }
    return [...map.values()]
  }
  const mergedProviders = mergeByKey(globalCfg.providers, localCfg.providers, (p) => p.id)
  const mergedMcp = mergeByKey(globalCfg.mcpServers ?? [], localCfg.mcpServers ?? [], (m) => m.id)
  const mergedLsp = mergeByKey(globalCfg.lspServers ?? [], localCfg.lspServers ?? [], (l) =>
    l.ext.toLowerCase(),
  )
  return {
    providers: mergedProviders,
    mcpServers: mergedMcp,
    lspServers: mergedLsp,
    ...((localCfg.verifyCommand ?? globalCfg.verifyCommand)
      ? { verifyCommand: localCfg.verifyCommand ?? globalCfg.verifyCommand }
      : {}),
    ...((localCfg.verifyCommands ?? globalCfg.verifyCommands) !== undefined
      ? { verifyCommands: localCfg.verifyCommands ?? globalCfg.verifyCommands }
      : {}),
    ...((localCfg.verifyMode ?? globalCfg.verifyMode)
      ? { verifyMode: localCfg.verifyMode ?? globalCfg.verifyMode }
      : {}),
    ...((localCfg.bashAllowlist ?? globalCfg.bashAllowlist)
      ? { bashAllowlist: localCfg.bashAllowlist ?? globalCfg.bashAllowlist }
      : {}),
    ...((localCfg.networkProfile ?? globalCfg.networkProfile)
      ? { networkProfile: localCfg.networkProfile ?? globalCfg.networkProfile }
      : {}),
  }
}

// Model terakhir dipakai (satu nilai global) — default sesi berikutnya bila
// tanpa --model dan modelnya masih ada di config. File kecil terpisah
// (~/.minicode/state.json, bukan config provider) agar tak ikut ter-commit
// dan tak bercampur merge global/lokal. Fire-and-forget oleh pemanggil:
// IO gagal tak boleh menggagalkan sesi.
const statePath = () => join(homeDir(), ".minicode", "state.json")

export async function loadLastModel(): Promise<string | undefined> {
  try {
    const raw = await readFile(statePath(), "utf8")
    const m = (parseJsonFile(raw) as { lastModel?: unknown }).lastModel
    return typeof m === "string" && m ? m : undefined
  } catch {
    return undefined
  }
}

async function updateStateAtomic(mutate: (cur: Record<string, unknown>) => void): Promise<void> {
  const path = statePath()
  return withConfigLock(path, async () => {
    await mkdir(join(homeDir(), ".minicode"), { recursive: true, mode: 0o700 }).catch(() => {})
    let cur: Record<string, unknown> = {}
    try {
      cur = parseJsonFile(await readFile(path, "utf8")) as Record<string, unknown>
    } catch {}
    mutate(cur)
    await atomicWriteText(path, JSON.stringify(cur))
  })
}

export async function saveLastModel(id: string): Promise<void> {
  return updateStateAtomic((cur) => {
    cur.lastModel = id
  })
}

/** Bahasa UI ("en"|"id") dari state.json; undefined = belum memilih. */
export async function loadLang(): Promise<"en" | "id" | undefined> {
  try {
    const raw = await readFile(statePath(), "utf8")
    const l = (parseJsonFile(raw) as { lang?: unknown }).lang
    return l === "en" || l === "id" ? l : undefined
  } catch {
    return undefined
  }
}

export async function saveLang(lang: "en" | "id"): Promise<void> {
  return updateStateAtomic((cur) => {
    cur.lang = lang
  })
}

/** Pembaru atomik bersama untuk file config global/lokal dengan proteksi corrupt backup. */
export async function updateConfigAtomic(
  opts: { global?: boolean; cwd?: string },
  mutate: (cfg: MinicodeConfig) => void,
): Promise<void> {
  const path =
    (opts.global ?? true) ? globalConfigPath() : resolve(opts.cwd ?? process.cwd(), LOCAL)
  return withConfigLock(path, async () => {
    let cfg: MinicodeConfig = { providers: [] }
    let raw = ""
    try {
      raw = await readFile(path, "utf8")
      cfg = normalizeConfig(parseJsonFile(raw))
    } catch (e) {
      if (e instanceof SyntaxError) {
        const backup = `${path}.corrupt.${Date.now()}`
        await atomicWriteText(backup, raw).catch(() => {})
        throw new Error(`config corrupt: ${path} — backup to ${backup}: ${e.message}`)
      }
      if ((e as Error).message?.includes("config corrupt")) throw e
      if ((e as NodeJS.ErrnoException).code && (e as NodeJS.ErrnoException).code !== "ENOENT") {
        throw e
      }
    }
    mutate(cfg)
    await writeConfigAtomic(path, cfg)
  })
}

export async function saveMcpServer(
  entry: McpServerEntry,
  opts: { global?: boolean; cwd?: string } = {},
) {
  if (!entry.id || (!entry.command && !entry.url))
    throw new Error("mcp entry needs an id + (command for stdio or url for http)")
  return updateConfigAtomic(opts, (cfg) => {
    cfg.mcpServers ??= []
    const idx = cfg.mcpServers.findIndex((m) => m.id === entry.id)
    if (idx >= 0) cfg.mcpServers[idx] = entry
    else cfg.mcpServers.push(entry)
  })
}

export async function removeMcpServer(id: string, opts: { global?: boolean; cwd?: string } = {}) {
  return updateConfigAtomic(opts, (cfg) => {
    cfg.mcpServers = (cfg.mcpServers ?? []).filter((m) => m.id !== id)
  })
}

function normalizeExt(ext: string): string {
  return ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`
}

export async function saveLspServer(
  entry: LspServerEntry,
  opts: { global?: boolean; cwd?: string } = {},
) {
  if (!entry.ext || !entry.command) throw new Error("lsp ext/command required")
  return updateConfigAtomic(opts, (cfg) => {
    cfg.lspServers ??= []
    const ext = normalizeExt(entry.ext)
    const idx = cfg.lspServers.findIndex((l) => l.ext.toLowerCase() === ext)
    if (idx >= 0) cfg.lspServers[idx] = { ...entry, ext }
    else cfg.lspServers.push({ ...entry, ext })
  })
}

export async function removeLspServer(ext: string, opts: { global?: boolean; cwd?: string } = {}) {
  return updateConfigAtomic(opts, (cfg) => {
    cfg.lspServers = (cfg.lspServers ?? []).filter((l) => l.ext.toLowerCase() !== normalizeExt(ext))
  })
}
