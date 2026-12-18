// Meta workspace yang bisa dijawab TANPA daemon/kernel.
//
// Peek Desktop boleh mengetahui providers, model, bahasa, dan daftar berkas
// langsung dari config + filesystem. Yang ditunda sampai mount hanyalah state
// milik kernel: `skills` (hasil load tool) dan `live` (usage/run/kernel).
// Field yang sama dibentuk di sini supaya UI tidak perlu tahu beda sumber.
import { loadConfig, loadLang } from "../config.ts"
import { resolveContextWindow } from "../policy/context-window.ts"
import { effortOptionsForModel } from "../providers/effort.ts"
import { listWorkspaceFiles } from "./workspace-files.ts"

export type LocalReasoningEffort = "default" | "low" | "medium" | "high"

export interface LocalWorkspaceMeta {
  cwd: string
  lang: "en" | "id"
  providers: Array<{
    id: string
    baseUrl: string
    models: string[]
    modelDetails?: Record<
      string,
      {
        contextWindowTokens?: number
        contextWindowSource?: string
        reasoningOptions: LocalReasoningEffort[]
        reasoningEffort: LocalReasoningEffort
        providerReasoningEffort?: "low" | "medium" | "high"
      }
    >
    hasApiKey: boolean
  }>
  mcpServers: Array<{ id: string; command: string }>
  lspServers: Array<{ ext: string; command: string }>
  skills: Array<{ name: string; description: string }>
  files: string[]
  tasks: Array<{ taskId: string; title: string; status: string; blockedReason?: string }>
  live: null
  /** true = skills/tasks/live belum tersedia karena kernel belum mount. */
  metaPartial: true
}

/** Bentuk ringkas provider untuk UI Desktop (dipakai juga oleh daemon-interactive). */
export function localProviderSummaries(
  cfg: Awaited<ReturnType<typeof loadConfig>>,
): LocalWorkspaceMeta["providers"] {
  return cfg.providers.map((p) => ({
    id: p.id,
    baseUrl: p.baseUrl,
    models: p.models ?? [],
    modelDetails: Object.fromEntries(
      (p.models ?? []).map((model) => {
        const context = resolveContextWindow(cfg, `${p.id}::${model}`)
        const options = effortOptionsForModel(model)
        const selectedEffort = p.reasoningEfforts?.[model] ?? "default"
        return [
          model,
          {
            contextWindowTokens: context.tokens,
            contextWindowSource: context.origin
              ? `${context.source} · ${context.origin}`
              : context.source,
            reasoningOptions: options,
            reasoningEffort: options.includes(selectedEffort as LocalReasoningEffort)
              ? (selectedEffort as LocalReasoningEffort)
              : "default",
            ...(p.reasoningEffort ? { providerReasoningEffort: p.reasoningEffort } : {}),
          },
        ]
      }),
    ),
    hasApiKey: Boolean(p.apiKey && p.apiKey.trim().length > 0),
  }))
}

export async function loadLocalWorkspaceMeta(opts: {
  cwd: string
  allowLocal?: boolean
  /** Dipakai bila `loadLang()` belum pernah disimpan (paritas `currentLocale`). */
  langFallback?: "en" | "id"
  filesLimit?: number
  filesTimeoutMs?: number
}): Promise<LocalWorkspaceMeta> {
  const cwd = opts.cwd
  const [cfg, storedLang, files] = await Promise.all([
    loadConfig(cwd, { allowLocal: opts.allowLocal }),
    loadLang(),
    listWorkspaceFiles(cwd, opts.filesLimit ?? 400, opts.filesTimeoutMs ?? 450),
  ])
  return {
    cwd,
    lang: storedLang ?? opts.langFallback ?? "en",
    providers: localProviderSummaries(cfg),
    mcpServers: (cfg.mcpServers ?? []).map((m) => ({
      id: m.id,
      command: m.command ?? m.url ?? "",
    })),
    lspServers: (cfg.lspServers ?? []).map((l) => ({ ext: l.ext, command: l.command })),
    skills: [],
    files,
    tasks: [],
    live: null,
    metaPartial: true,
  }
}
