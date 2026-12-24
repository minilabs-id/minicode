import { escapeHtml } from "./markdown.ts"

/** Header halaman Settings yang tetap di atas; body scroll di bawahnya. */
export function settingsPageHead(titleHtml: string, actionsHtml: string): string {
  return (
    `<div class="settings-page-head">` +
    `<div class="settings-page-head-text"><h2 class="pane-section-title">${titleHtml}</h2></div>` +
    (actionsHtml ? `<div class="settings-inline-actions">${actionsHtml}</div>` : "") +
    `</div>`
  )
}

/** Bungkus isi tab: header tetap + body yang scroll sendiri. */
export function settingsPageShell(headHtml: string, bodyHtml: string): string {
  return headHtml + `<div class="settings-page-body">${bodyHtml}</div>`
}

export interface GeneralSettingsBodyOptions {
  isEn: boolean
  workMode: "DISCUSS" | "BUILD"
  permissionMode: "auto" | "ask"
  hasSession: boolean
  permissionModeBusy: boolean
  lang: "id" | "en"
  notificationsEnabled: boolean
  appVersion: string
  canCheckUpdate: boolean
  updateCheckInFlight: boolean
  updateInstallActions: string
}

/** Isi tab General: pisahkan konteks sesi aktif dari preferensi aplikasi. */
export function buildGeneralSettingsBody(opts: GeneralSettingsBodyOptions): string {
  const { isEn } = opts
  return (
    `<section class="settings-card">` +
    `<h3 class="pane-section-title">${isEn ? "Active session" : "Sesi aktif"}</h3>` +
    `<div class="field-row"><div><strong>${isEn ? "Work mode" : "Mode kerja"}</strong></div>` +
    `<div class="seg-group" role="group" aria-label="${isEn ? "Work mode" : "Mode kerja"}">` +
    `<button type="button" class="seg-btn ${opts.workMode === "DISCUSS" ? "active" : ""}" data-set-wm="DISCUSS" aria-pressed="${opts.workMode === "DISCUSS"}" ${!opts.hasSession || opts.permissionModeBusy ? "disabled" : ""}>${isEn ? "Discuss" : "Diskusi"}</button>` +
    `<button type="button" class="seg-btn ${opts.workMode === "BUILD" ? "active" : ""}" data-set-wm="BUILD" aria-pressed="${opts.workMode === "BUILD"}" ${!opts.hasSession || opts.permissionModeBusy ? "disabled" : ""}>${isEn ? "Build" : "Bangun"}</button>` +
    `</div></div>` +
    `<div class="field-row access-row"><div><strong>${isEn ? "Permission mode" : "Mode izin"}</strong></div>` +
    `<div class="seg-group" role="group" aria-label="${isEn ? "Permission mode" : "Mode izin"}">` +
    `${(["auto", "ask"] as const)
      .map((m) => {
        const label = isEn
          ? m === "auto" ? "Auto" : "Ask first"
          : m === "auto" ? "Otomatis" : "Tanya dulu"
        return `<button type="button" class="seg-btn ${opts.permissionMode === m ? "active" : ""}" data-set-pm="${m}" aria-pressed="${opts.permissionMode === m}" ${!opts.hasSession || opts.permissionModeBusy ? "disabled" : ""}>${label}</button>`
      })
      .join("")}` +
    `</div></div>` +
    `</section>` +
    `<section class="settings-card">` +
    `<h3 class="pane-section-title">${isEn ? "Application" : "Aplikasi"}</h3>` +
    `<div class="field-row"><div><strong>${isEn ? "Language" : "Bahasa"}</strong></div>` +
    `<div class="seg-group" role="group" aria-label="${isEn ? "Interface language" : "Bahasa antarmuka"}">` +
    `<button type="button" class="seg-btn ${opts.lang === "id" ? "active" : ""}" data-set-lang="id" aria-pressed="${opts.lang === "id"}">Indonesia</button>` +
    `<button type="button" class="seg-btn ${opts.lang === "en" ? "active" : ""}" data-set-lang="en" aria-pressed="${opts.lang === "en"}">English</button>` +
    `</div></div>` +
    `<div class="field-row"><div><strong>${isEn ? "Notifications" : "Notifikasi"}</strong></div>` +
    `<div class="seg-group" role="group" aria-label="${isEn ? "Notifications" : "Notifikasi"}">` +
    `<button type="button" class="seg-btn ${opts.notificationsEnabled ? "active" : ""}" data-set-notify="1" aria-pressed="${opts.notificationsEnabled}">${isEn ? "On" : "Aktif"}</button>` +
    `<button type="button" class="seg-btn ${!opts.notificationsEnabled ? "active" : ""}" data-set-notify="0" aria-pressed="${!opts.notificationsEnabled}">${isEn ? "Off" : "Mati"}</button>` +
    `</div></div>` +
    `<div class="field-row update-row"><div><strong>${isEn ? "Version" : "Versi"}</strong></div>` +
    `<div class="settings-inline-actions"><span class="settings-version-value" id="settings-app-version">${escapeHtml(opts.appVersion)}</span>` +
    `${opts.updateInstallActions}${opts.canCheckUpdate ? `<button type="button" class="btn" id="settings-check-update" title="${isEn ? "Check for updates now" : "Periksa pembaruan sekarang"}" ${opts.updateCheckInFlight ? "disabled aria-busy=\"true\"" : ""}>${opts.updateCheckInFlight ? `<i class="bi bi-arrow-repeat bi-icon spin" aria-hidden="true"></i>` : `<i class="bi bi-arrow-repeat bi-icon" aria-hidden="true"></i>`}<span>${opts.updateCheckInFlight ? (isEn ? "Checking…" : "Memeriksa…") : isEn ? "Check now" : "Periksa"}</span></button>` : ""}</div></div>` +
    `</section>`
  )
}

export interface ProviderRowInfoOptions {
  id: string
  site: string
  baseUrl: string
  modelCountLabel: string
  hasApiKey: boolean
  isEn: boolean
}

/** Metadata ringkas baris provider; status key hanya boolean, bukan secret. */
export function buildProviderRowInfoHtml(opts: ProviderRowInfoOptions): string {
  return (
    `<strong title="${escapeHtml(opts.id)}">${escapeHtml(opts.site)}</strong>` +
    `<span class="provider-meta">${escapeHtml(opts.baseUrl)} · ${escapeHtml(opts.modelCountLabel)}</span>`
  )
}

export function providerKeyPlaceholder(editing: boolean, hasSavedKey: boolean, isEn: boolean): string {
  if (hasSavedKey) {
    return isEn ? "API key saved — leave blank to keep it" : "API key tersimpan — kosongkan untuk tetap memakai"
  }
  if (editing) {
    return isEn ? "Leave blank to keep current key" : "Kosongkan untuk tetap memakai kunci lama"
  }
  return "sk-..."
}
