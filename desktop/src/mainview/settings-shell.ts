import type { SettingsTab, SettingsTabGroup, SettingsTabItem } from "./settings-tabs.ts"

export interface SettingsShellOptions {
  isEn: boolean
  tab: SettingsTab
  tabs: SettingsTabItem[]
  navOrientation: "horizontal" | "vertical"
}

/** Kerangka modal Settings: judul, sidebar tab, dan pane kosong. */
export function buildSettingsShellHtml(opts: SettingsShellOptions): string {
  const { isEn, tab } = opts
  const groups: Array<{ id: SettingsTabGroup; label: string }> = [
    { id: "workspace", label: isEn ? "Workspace" : "Ruang kerja" },
    { id: "help", label: isEn ? "Help" : "Bantuan" },
  ]
  const sideNavHtml = groups
    .map((group) => {
      const tabsHtml = opts.tabs
        .filter((item) => item.group === group.id)
        .map(
          (item) =>
            `<button type="button" id="settings-tab-${item.id}" role="tab" aria-controls="settings-pane" aria-keyshortcuts="Alt+${item.key}" title="Alt+${item.key}" aria-selected="${item.id === tab ? "true" : "false"}" tabindex="${item.id === tab ? "0" : "-1"}" class="side-btn ${item.id === tab ? "active" : ""}" data-stab="${item.id}">` +
            `<span class="side-main">${item.icon ? `<i class="bi bi-${item.icon} bi-icon" aria-hidden="true"></i>` : ""}<span>${item.label}</span></span></button>`,
        )
        .join("")
      return `<div class="settings-side-group" role="presentation"><div class="settings-side-label" role="presentation">${group.label}</div>${tabsHtml}</div>`
    })
    .join("")
  return (
    `<div class="modal settings-modal" role="dialog" aria-modal="true" aria-label="${isEn ? "Settings" : "Pengaturan"}">` +
    `<div class="modal-head"><span class="settings-title">${isEn ? "Settings" : "Pengaturan"}</span><button type="button" class="settings-close" id="m-close" title="${isEn ? "Close settings (Esc)" : "Tutup pengaturan (Esc)"}" aria-label="${isEn ? "Close settings" : "Tutup pengaturan"}"><i class="bi bi-x-lg bi-icon" aria-hidden="true"></i></button></div>` +
    `<div class="settings-shell">` +
    `<aside class="settings-sidebar">` +
    `<nav class="side-nav" role="tablist" aria-orientation="${opts.navOrientation}">${sideNavHtml}</nav>` +
    `</aside>` +
    `<div id="settings-pane" class="settings-pane" role="tabpanel" aria-labelledby="settings-tab-${tab}"></div>` +
    `</div></div>`
  )
}
