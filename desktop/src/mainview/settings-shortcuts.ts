import { escapeHtml } from "./markdown.ts"

export interface ShortcutGroup {
  title: string
  rows: Array<[string, string]>
}

/** Sumber tunggal daftar pintasan yang ditampilkan di tab Shortcuts. */
export function shortcutGroupsFor(isEn: boolean): ShortcutGroup[] {
  return isEn
    ? [
        {
          title: "Composer",
          rows: [
            ["Enter", "Send / steer"],
            ["Shift+Enter / Ctrl+J", "New line"],
            ["Ctrl+R", "Search history"],
          ],
        },
        {
          title: "Navigation",
          rows: [
            ["Tab / Shift+Tab", "Work mode / Permission"],
            ["Ctrl+B", "Sidebar"],
            ["Ctrl+,", "Settings"],
            ["Alt+1..4", "Switch Settings tab (when open)"],
          ],
        },
        {
          title: "Dialogs",
          rows: [
            ["A / Shift+A / N / Esc", "Approval"],
            ["1..9", "Ask option"],
            ["Esc", "Close dialog / stop run / clear draft"],
          ],
        },
      ]
    : [
        {
          title: "Composer",
          rows: [
            ["Enter", "Kirim / steer"],
            ["Shift+Enter / Ctrl+J", "Baris baru"],
            ["Ctrl+R", "Cari riwayat"],
          ],
        },
        {
          title: "Navigasi",
          rows: [
            ["Tab / Shift+Tab", "Mode kerja / Permission"],
            ["Ctrl+B", "Sidebar"],
            ["Ctrl+,", "Pengaturan"],
            ["Alt+1..4", "Pindah tab Settings (saat terbuka)"],
          ],
        },
        {
          title: "Dialog",
          rows: [
            ["A / Shift+A / N / Esc", "Approval"],
            ["1..9", "Pilih opsi Ask"],
            ["Esc", "Tutup dialog / stop run / bersihkan draft"],
          ],
        },
      ]
}

export function renderShortcutsBody(isEn: boolean): string {
  return shortcutGroupsFor(isEn)
    .map(
      (group) =>
        `<section class="settings-card"><h3 class="pane-section-title">${escapeHtml(group.title)}</h3><div class="kbd-grid">${group.rows
          .map(
            ([keys, desc]) =>
              `<div class="kbd-row"><span>${escapeHtml(desc)}</span><kbd>${escapeHtml(keys)}</kbd></div>`,
          )
          .join("")}</div></section>`,
    )
    .join("")
}
