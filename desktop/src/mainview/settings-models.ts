import type { DesktopWorkspaceMetaDto } from "../shared/rpc.ts"

type ProviderEntry = DesktopWorkspaceMetaDto["providers"][number]

export interface ModelOptionItem {
  provider: string
  providerId: string
  model: string
  qualified: string
  active: boolean
  detail?: NonNullable<ProviderEntry["modelDetails"]>[string]
}

export interface ModelFilterResult {
  allItems: ModelOptionItem[]
  items: ModelOptionItem[]
  flat: string[]
  activeItem: ModelOptionItem | undefined
}

/**
 * Bangun daftar model terfilter + urutan stabil. Dipisah dari renderer agar
 * pencarian model dapat diuji tanpa DOM dan tidak mengubah urutan saat aktif.
 */
export function filterModelOptions(
  providers: readonly ProviderEntry[],
  query: string,
  currentModel: string,
  providerLabel: (provider: ProviderEntry) => string,
): ModelFilterResult {
  const q = query.trim().toLowerCase()
  const unqualifiedActiveProvider = providers.find((provider) =>
    provider.models.includes(currentModel),
  )?.id
  const allItems: ModelOptionItem[] = []
  const items: ModelOptionItem[] = []
  for (const provider of providers) {
    const label = providerLabel(provider)
    for (const model of provider.models) {
      const qualified = `${provider.id}::${model}`
      const entry: ModelOptionItem = {
        provider: label,
        providerId: provider.id,
        model,
        qualified,
        active:
          currentModel === qualified ||
          (currentModel === model && provider.id === unqualifiedActiveProvider),
        detail: provider.modelDetails?.[model],
      }
      allItems.push(entry)
      const searchable = `${provider.id} ${label} ${model} ${qualified}`.toLowerCase()
      if (!q || searchable.includes(q)) items.push(entry)
    }
  }
  items.sort(
    (a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model),
  )
  const activeItem = allItems.find((item) => item.active)
  return { allItems, items, flat: items.map((item) => item.qualified), activeItem }
}
