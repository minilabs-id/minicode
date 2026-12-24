export type SettingsTab = "workspace" | "models" | "providers" | "help"

export interface ProviderDraft { baseUrl: string; apiKey: string }

export interface SettingsRuntimeState {
  models: {
    query: string
    navIndex: number
    searchOpen: boolean
  }
  provider: {
    open: boolean
    editingId: string | null
    saving: boolean
    testing: boolean
    syncing: boolean
    morph: "enter" | "leave" | null
    pendingDeleteId: string | null
    deleting: boolean
    error: string
    search: string
    searchOpen: boolean
    draft: ProviderDraft
    baseline: ProviderDraft
  }
}

export function createInitialSettingsRuntime(): SettingsRuntimeState {
  return {
    models: { query: "", navIndex: 0, searchOpen: false },
    provider: {
      open: false,
      editingId: null,
      saving: false,
      testing: false,
      syncing: false,
      morph: null,
      pendingDeleteId: null,
      deleting: false,
      error: "",
      search: "",
      searchOpen: false,
      draft: { baseUrl: "", apiKey: "" },
      baseline: { baseUrl: "", apiKey: "" },
    },
  }
}

/** State runtime Settings terpusat; reset saat modal ditutup. */
export const settingsRuntime: SettingsRuntimeState = createInitialSettingsRuntime()

export function resetSettingsRuntime(): void {
  const fresh = createInitialSettingsRuntime()
  settingsRuntime.models.query = fresh.models.query
  settingsRuntime.models.navIndex = fresh.models.navIndex
  settingsRuntime.models.searchOpen = fresh.models.searchOpen
  Object.assign(settingsRuntime.provider, fresh.provider, {
    draft: { baseUrl: "", apiKey: "" },
    baseline: { baseUrl: "", apiKey: "" },
  })
}

export function resetProviderRuntime(): void {
  const p = settingsRuntime.provider
  p.open = false
  p.editingId = null
  p.saving = false
  p.testing = false
  p.morph = null
  p.pendingDeleteId = null
  p.deleting = false
  p.error = ""
  p.draft = { baseUrl: "", apiKey: "" }
  p.baseline = { baseUrl: "", apiKey: "" }
}

export interface SearchOutsideCheckTarget {
  inSearchSlot: boolean
  inModelEntry: boolean
  inProviderRow: boolean
  inInteractiveControl: boolean
}

/**
 * Tentukan apakah interaksi menutup & mengosongkan search Settings.
 * Pada `pointerdown`, baris provider tetap dikecualikan agar daftar tidak berubah
 * sebelum `click` sampai ke tombol Edit/Hapus; pada `click`, area kosong/teks
 * baris provider tetap menutup search.
 */
export function shouldCloseSettingsSearch(
  phase: "pointerdown" | "click",
  target: SearchOutsideCheckTarget,
): boolean {
  if (target.inSearchSlot) return false
  if (target.inModelEntry) return false
  if (target.inProviderRow) {
    if (phase === "pointerdown") return false
    if (target.inInteractiveControl) return false
  }
  return true
}
