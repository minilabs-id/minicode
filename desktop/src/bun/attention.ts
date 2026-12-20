// Notifikasi "attention" sisi main process.
//
// Renderer mengirim ringkasan antrean (approval/ask) yang sudah digabung; modul
// ini hanya mengeksekusi efek OS yang minimalis:
//   - prefix jumlah di judul jendela saat unfokus,
//   - tray kecil (hanya saat ada antrean & jendela tidak fokus) dengan menu
//     buka-sesi / jeda / matikan,
//   - satu toast singkat per sesi (tanpa args/path/pertanyaan mentah).
//
// Tidak ada auto-focus: jendela hanya diaktifkan dari aksi eksplisit pengguna.

import { existsSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { Tray, Utils } from "electrobun/main"
import type { BrowserWindow } from "electrobun/bun"
import {
  attentionTotal,
  formatAttentionTitle,
  formatAttentionToast,
  formatTurnToast,
  planAttentionToasts,
  planTurnToasts,
  type AttentionItem,
  type AttentionNotifyState,
  type AttentionPayload,
  type TurnNotifyState,
} from "../shared/attention.ts"
import type { DesktopLang } from "../shared/rpc.ts"

const PAUSE_MS = 60 * 60 * 1_000

export interface DesktopAttentionPrefs {
  notificationsEnabled?: boolean
  notificationsPausedUntil?: number
}

export interface DesktopAttentionOptions {
  window: BrowserWindow
  baseTitle: string
  lang?: DesktopLang
  prefs: DesktopAttentionPrefs
  onOpenSession: (sid: string) => void
  onPrefsChange: (patch: DesktopAttentionPrefs) => void
}

function resolveTrayImagePath(): string {
  const modDir = import.meta.dir
  const execDir = dirname(process.execPath)
  const candidates = [
    resolve(execDir, "..", "Resources", "app.ico"),
    resolve(execDir, "Resources", "app.ico"),
    resolve(modDir, "..", "..", "assets", "icon.png"),
    resolve(modDir, "..", "..", "assets", "icon.ico"),
  ]
  return candidates.find((path) => existsSync(path)) ?? ""
}

export class DesktopAttention {
  readonly #opts: DesktopAttentionOptions
  #baseTitle: string
  #lang: DesktopLang
  #enabled: boolean
  #pausedUntil: number | null
  #tray: Tray | null = null
  #items: AttentionItem[] = []
  #focused = true
  #notify: AttentionNotifyState = { seen: {}, lastAnyAt: 0 }
  /** Dedupe/cooldown notifikasi turn selesai/gagal (terpisah dari dialog). */
  #turnNotify: TurnNotifyState = { seen: {}, lastAnyAt: 0 }

  constructor(opts: DesktopAttentionOptions) {
    this.#opts = opts
    this.#baseTitle = opts.baseTitle
    this.#lang = opts.lang ?? "id"
    this.#enabled = opts.prefs.notificationsEnabled !== false
    this.#pausedUntil =
      typeof opts.prefs.notificationsPausedUntil === "number"
        ? opts.prefs.notificationsPausedUntil
        : null
  }

  /** Judul dasar berubah saat workspace/sesi berganti; prefix mengikuti antrean. */
  setBaseTitle(title: string): void {
    this.#baseTitle = title
    this.#applyTitle()
  }

  /** Sinkronkan preferensi notifikasi dari Settings tanpa restart. */
  setPrefs(patch: DesktopAttentionPrefs): void {
    if (typeof patch.notificationsEnabled === "boolean") this.#enabled = patch.notificationsEnabled
    if (typeof patch.notificationsPausedUntil === "number") {
      this.#pausedUntil = patch.notificationsPausedUntil > 0 ? patch.notificationsPausedUntil : null
    }
    this.#syncTray()
  }

  update(payload: AttentionPayload): void {
    this.#focused = payload.focused
    this.#lang = payload.lang
    this.#items = payload.items
    this.#applyTitle()
    this.#syncTray()
    const now = Date.now()
    const paused = this.#isPaused(now)
    const plan = planAttentionToasts({
      items: payload.items,
      focused: payload.focused,
      enabled: this.#enabled,
      pausedUntil: paused ? (this.#pausedUntil ?? now + PAUSE_MS) : null,
      now,
      state: this.#notify,
    })
    this.#notify = plan.state
    for (const item of plan.toasts) {
      const toast = formatAttentionToast(item, payload.lang)
      try {
        Utils.showNotification({
          id: toast.id,
          title: toast.title,
          body: toast.body,
          silent: false,
          showWhenFocused: false,
        })
      } catch {
        // Toast best-effort: tray + judul jendela tetap menjadi fallback.
      }
    }
    // Turn selesai/gagal di sesi yang tidak sedang dilihat: satu toast
    // informatif per pembaruan, dengan dedupe per turn dan cooldown sendiri.
    const turnPlan = planTurnToasts({
      turns: payload.turns ?? [],
      focused: payload.focused,
      ...(payload.activeSid ? { activeSid: payload.activeSid } : {}),
      enabled: this.#enabled,
      pausedUntil: paused ? (this.#pausedUntil ?? now + PAUSE_MS) : null,
      now,
      state: this.#turnNotify,
    })
    this.#turnNotify = turnPlan.state
    for (const item of turnPlan.toasts) {
      // Fokus: kartu in-app (ikon Bootstrap) yang tampil; OS toast hanya saat unfokus.
      if (payload.focused) continue
      const toast = formatTurnToast(item, payload.lang)
      try {
        Utils.showNotification({
          id: toast.id,
          title: toast.title,
          body: toast.body,
          silent: item.status === "completed",
          showWhenFocused: false,
        })
      } catch {
        // Notifikasi informasi, bukan jalur kritis.
      }
    }
  }

  dispose(): void {
    try {
      this.#tray?.remove()
    } catch {}
    this.#tray = null
  }

  #isPaused(now = Date.now()): boolean {
    return this.#pausedUntil !== null && this.#pausedUntil > now
  }

  #applyTitle(): void {
    const title = formatAttentionTitle(this.#baseTitle, attentionTotal(this.#items), this.#focused)
    try {
      this.#opts.window.setTitle(title)
    } catch {}
  }

  #ensureTray(): Tray | null {
    if (this.#tray) return this.#tray
    try {
      const tray = new Tray({
        title: "MiniCode",
        image: resolveTrayImagePath(),
        width: 16,
        height: 16,
      })
      tray.on("tray-clicked", (event: unknown) => {
        const action = (event as { data?: { action?: string } } | undefined)?.data?.action
        if (typeof action === "string") this.#onTrayAction(action)
      })
      this.#tray = tray
      return tray
    } catch {
      return null
    }
  }

  #syncTray(): void {
    if (this.#items.length === 0 || this.#focused) {
      try {
        this.#tray?.setVisible(false)
      } catch {}
      return
    }
    const tray = this.#ensureTray()
    if (!tray) return
    const isEn = this.#lang === "en"
    try {
      tray.setVisible(true)
      tray.setTitle(`MiniCode · ${attentionTotal(this.#items)}`)
    } catch {}
    const entries: Array<Record<string, unknown>> = this.#items.slice(0, 3).map((item) => ({
      type: "normal",
      label: this.#itemLabel(item, isEn),
      action: `open:${item.sid}`,
    }))
    if (this.#items.length > 3) {
      entries.push({
        type: "normal",
        label: isEn ? `+${this.#items.length - 3} more sessions` : `+${this.#items.length - 3} sesi lain`,
        action: "noop",
        enabled: false,
      })
    }
    entries.push({ type: "separator" })
    entries.push({
      type: "normal",
      label: this.#enabled
        ? isEn
          ? "Mute notifications"
          : "Matikan notifikasi"
        : isEn
          ? "Enable notifications"
          : "Aktifkan notifikasi",
      action: "toggle",
    })
    entries.push({
      type: "normal",
      label: this.#isPaused()
        ? isEn
          ? "Resume notifications"
          : "Lanjutkan notifikasi"
        : isEn
          ? "Pause 1 hour"
          : "Jeda 1 jam",
      action: "pause",
    })
    entries.push({ type: "separator" })
    entries.push({ type: "normal", label: isEn ? "Open MiniCode" : "Buka MiniCode", action: "show" })
    try {
      tray.setMenu(entries as never)
    } catch {}
  }

  #itemLabel(item: AttentionItem, isEn: boolean): string {
    const kind = item.kind === "approval" ? (isEn ? "Approval" : "Persetujuan") : isEn ? "Question" : "Pertanyaan"
    const tool = item.label ? ` · ${item.label}` : ""
    const more = item.count > 1 ? ` +${item.count - 1}` : ""
    const where = item.title ? ` · ${item.title}` : ""
    return `${kind}${tool}${more}${where}`.slice(0, 72)
  }

  #onTrayAction(action: string): void {
    // Linux/AppIndicator bisa mengirim aksi kosong untuk klik ikon mentah.
    if (action === "show" || action === "") {
      try {
        this.#opts.window.show()
        this.#opts.window.activate()
      } catch {}
      return
    }
    if (action === "toggle") {
      this.#enabled = !this.#enabled
      this.#opts.onPrefsChange({ notificationsEnabled: this.#enabled })
      this.#syncTray()
      return
    }
    if (action === "pause") {
      this.#pausedUntil = this.#isPaused() ? null : Date.now() + PAUSE_MS
      this.#opts.onPrefsChange({
        notificationsPausedUntil: this.#pausedUntil ?? 0,
      })
      this.#syncTray()
      return
    }
    if (action.startsWith("open:")) {
      const sid = action.slice("open:".length)
      if (!sid) return
      try {
        this.#opts.window.show()
        this.#opts.window.activate()
      } catch {}
      this.#opts.onOpenSession(sid)
    }
  }
}
