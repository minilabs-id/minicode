export type SettingsTab = "workspace" | "models" | "providers" | "help"
export type SettingsTabGroup = "workspace" | "help"

export interface SettingsTabItem {
  id: SettingsTab
  label: string
  key: string
  icon: string
  group: SettingsTabGroup
}

const STORAGE_SETTINGS_TAB = "minicode.desktop.settingsTab"
const VALID_TABS: readonly SettingsTab[] = ["workspace", "models", "providers", "help"]

/** Urutan array = urutan sidebar = nomor Alt+1..4. */
export function buildSettingsTabs(isEn: boolean): SettingsTabItem[] {
  return [
    { id: "workspace", label: isEn ? "General" : "Umum", key: "1", icon: "sliders", group: "workspace" },
    { id: "models", label: isEn ? "Models" : "Model", key: "2", icon: "robot", group: "workspace" },
    { id: "providers", label: isEn ? "Providers" : "Provider", key: "3", icon: "plug", group: "workspace" },
    { id: "help", label: isEn ? "Shortcuts" : "Pintasan", key: "4", icon: "keyboard", group: "help" },
  ]
}

export function rememberSettingsTab(tab: SettingsTab, storage: Storage = localStorage): void {
  try {
    storage.setItem(STORAGE_SETTINGS_TAB, tab)
  } catch {}
}

export function preferredSettingsTab(storage: Storage = localStorage): SettingsTab {
  try {
    const saved = storage.getItem(STORAGE_SETTINGS_TAB)
    if (saved && (VALID_TABS as readonly string[]).includes(saved)) return saved as SettingsTab
  } catch {}
  return "workspace"
}
