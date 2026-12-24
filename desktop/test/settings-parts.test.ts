import { describe, expect, test } from "bun:test"
import { readText, readMainviewSource } from "./eol.ts"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { buildSettingsTabs, preferredSettingsTab, rememberSettingsTab } from "../src/mainview/settings-tabs.ts"
import { filterModelOptions } from "../src/mainview/settings-models.ts"
import { resetSettingsRuntime, settingsRuntime, shouldCloseSettingsSearch } from "../src/mainview/settings-state.ts"
import { validateProviderInput } from "../src/mainview/settings-providers.ts"
import { buildSettingsShellHtml } from "../src/mainview/settings-shell.ts"
import { renderShortcutsBody, shortcutGroupsFor } from "../src/mainview/settings-shortcuts.ts"
import {
  buildGeneralSettingsBody,
  buildProviderRowInfoHtml,
  providerKeyPlaceholder,
  settingsPageHead,
  settingsPageShell,
} from "../src/mainview/settings-parts.ts"

describe("Settings parts terpisah", () => {
  test("empat tab tetap berurutan dan preferensi tab terakhir tersimpan", () => {
    expect(buildSettingsTabs(false).map((tab) => tab.id)).toEqual([
      "workspace",
      "models",
      "providers",
      "help",
    ])
    expect(buildSettingsTabs(true).map((tab) => tab.label)).toEqual([
      "General",
      "Models",
      "Providers",
      "Shortcuts",
    ])
    const store = new Map<string, string>()
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
    } as unknown as Storage
    expect(preferredSettingsTab(storage)).toBe("workspace")
    rememberSettingsTab("providers", storage)
    expect(preferredSettingsTab(storage)).toBe("providers")
    // Tab lama yang sudah dihapus dari sidebar wajib fallback ke workspace.
    store.set("minicode.desktop.settingsTab", "sessions")
    expect(preferredSettingsTab(storage)).toBe("workspace")
    store.set("minicode.desktop.settingsTab", "status")
    expect(preferredSettingsTab(storage)).toBe("workspace")
  })

  test("General memisahkan Sesi aktif dan Aplikasi", () => {
    const html = buildGeneralSettingsBody({
      isEn: false,
      workMode: "BUILD",
      permissionMode: "ask",
      hasSession: true,
      permissionModeBusy: false,
      lang: "id",
      notificationsEnabled: true,
      appVersion: "v0.91.2",
      canCheckUpdate: true,
      updateCheckInFlight: false,
      updateInstallActions: "",
    })
    expect(html).toContain("Sesi aktif")
    expect(html).toContain("Aplikasi")
    expect(html.indexOf("Sesi aktif")).toBeLessThan(html.indexOf("Aplikasi"))
    expect(html).toContain('data-set-wm="BUILD"')
    expect(html).toContain('data-set-lang="id"')
    expect(html).toContain("v0.91.2")
  })

  test("helper provider tidak pernah menampilkan nilai API key", () => {
    const row = buildProviderRowInfoHtml({
      id: "openai",
      site: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      modelCountLabel: "2 model",
      hasApiKey: true,
      isEn: false,
    })
    expect(row).not.toContain("sk-")
    expect(row).toContain("https://api.openai.com/v1")
    expect(providerKeyPlaceholder(true, true, false)).toContain("API key tersimpan")
    expect(providerKeyPlaceholder(false, false, true)).toBe("sk-...")
  })

  test("shortcut terstruktur per grup dan dirender dari sumber yang sama", () => {
    expect(shortcutGroupsFor(false).map((g) => g.title)).toEqual(["Composer", "Navigasi", "Dialog"])
    const html = renderShortcutsBody(false)
    expect(html).toContain("Pintasan".length > 0 ? "Composer" : "")
    expect(html).toContain("Navigasi")
    expect(html).toContain("Ctrl+,")
    expect(html).toContain("kbd-grid")
  })

  test("filter model stabil dan mendeteksi model aktif tanpa duplikat urutan", () => {
    const providers = [
      {
        id: "openai",
        baseUrl: "https://api.openai.com/v1",
        models: ["gpt-b", "gpt-a"],
        hasApiKey: true,
      },
      {
        id: "local",
        baseUrl: "http://localhost:11434/v1",
        models: ["llama"],
        hasApiKey: false,
      },
    ]
    const result = filterModelOptions(
      providers,
      "gpt",
      "openai::gpt-a",
      (provider) => provider.id,
    )
    expect(result.items.map((item) => item.qualified)).toEqual(["openai::gpt-a", "openai::gpt-b"])
    expect(result.activeItem?.qualified).toBe("openai::gpt-a")
    expect(result.flat).toEqual(["openai::gpt-a", "openai::gpt-b"])
  })

  test("validasi provider memetakan field URL dan API key", () => {
    expect(validateProviderInput({ baseUrl: "", apiKey: "x", editing: false, hasSavedKey: false })).toBe("url")
    expect(validateProviderInput({ baseUrl: "ftp://x", apiKey: "x", editing: false, hasSavedKey: false })).toBe("url")
    expect(
      validateProviderInput({ baseUrl: "https://api.example.com", apiKey: "", editing: true, hasSavedKey: false }),
    ).toBe("key")
    expect(
      validateProviderInput({ baseUrl: "https://api.example.com", apiKey: "", editing: true, hasSavedKey: true }),
    ).toBeNull()
  })

  test("state Settings terpusat dan reset membuang draft/search", () => {
    settingsRuntime.provider.search = "openai"
    settingsRuntime.provider.draft = { baseUrl: "https://x.test", apiKey: "secret" }
    settingsRuntime.provider.testing = true
    settingsRuntime.models.query = "gpt"
    resetSettingsRuntime()
    expect(settingsRuntime.provider.search).toBe("")
    expect(settingsRuntime.provider.draft).toEqual({ baseUrl: "", apiKey: "" })
    expect(settingsRuntime.provider.testing).toBe(false)
    expect(settingsRuntime.models.query).toBe("")
  })

  test("shell modal Settings dirender dari modul terpisah", () => {
    const html = buildSettingsShellHtml({
      isEn: false,
      tab: "providers",
      tabs: buildSettingsTabs(false),
      navOrientation: "vertical",
    })
    expect(html).toContain("settings-modal")
    expect(html).toContain('aria-selected="true"')
    expect(html).toContain('id="settings-tab-providers"')
    expect(html).toContain('id="settings-pane"')
  })

  test("page head/shell menjaga kontrak header menetap + body scroll", () => {
    const head = settingsPageHead("Providers", "<button>Tambah</button>")
    expect(head).toContain("settings-page-head")
    expect(head).toContain("Tambah")
    expect(settingsPageShell(head, "<div>x</div>")).toContain("settings-page-body")
  })

  test("search Models dan Providers berbagi kontrak layout, fokus, dan klik luar", () => {
    const indexTs = readMainviewSource()
    const css = readText(resolve(import.meta.dir, "../src/mainview/styles.css"), "utf8")

    // Kedua tab memakai kelas header & slot pencarian yang sama.
    expect(indexTs).toContain("data-toggle-model-search")
    expect(indexTs).toContain("data-toggle-provider-search")
    expect(indexTs).toMatch(/providerPanelHead[\s\S]*?model-picker-heading[\s\S]*?model-search-slot/)
    expect(indexTs).toMatch(/modelsHead[\s\S]*?model-picker-heading[\s\S]*?model-search-slot/)

    // Klik luar hanya di-bind sekali dan melayani kedua tab (tidak saling menimpa).
    const externalAssigns = indexTs.match(/closeSettingsSearchOnExternalClick\s*=\s*\(\)\s*=>/g) ?? []
    expect(externalAssigns).toHaveLength(1)
    expect(indexTs).toMatch(/if \(tab === "models"\) closeModelSearch\(\)\s*else if \(tab === "providers"\) closeProviderSearch\(\)/)

    // Penjaga repaint & signature konsisten untuk kedua input pencarian.
    expect(indexTs).toContain('ae.id === "model-filter"')
    expect(indexTs).toContain('ae.id === "provider-filter"')
    expect(indexTs).toContain("settingsRuntime.provider.search,")
    expect(indexTs).toContain("settingsRuntime.provider.searchOpen ? 1 : 0,")

    // Lebar final 50% area header dianimasikan lewat clip-path/transform (GPU) tanpa reflow width.
    const barRule = /\.model-search-bar\s*\{([^}]*)\}/s.exec(css)?.[1] ?? ""
    expect(barRule).toContain("width: calc((100% - 2 * var(--settings-head-pad-x)) * 0.5);")
    expect(barRule).toContain("position: absolute;")
    const controlRule = /\.model-search-control\s*\{([^}]*)\}/s.exec(css)?.[1] ?? ""
    expect(controlRule).toContain("clip-path:")
    expect(controlRule).not.toContain("transition: width")
    expect(css).toContain("max-width: calc(50% - 12px);")
    expect(css).not.toMatch(/\.model-picker-heading\.is-search-open[^{]*\.settings-page-head-text[^{]*display:\s*none/s)
    // Tinggi header seragam antara Models dan Providers (tidak override min-height).
    const headingRule = /\.model-picker-heading\s*\{([^}]*)\}/s.exec(css)?.[1] ?? ""
    expect(headingRule).not.toContain("min-height:")

    // Fokus tombol kaca pembesar tidak mencuri fokus saat aria-hidden dipasang,
    // dan tidak ada listener pointerdown duplikat di .settings-modal.
    expect((indexTs.match(/e\.preventDefault\(\)\s*open(?:Model|Provider)Search\(\)/g) ?? [])).toHaveLength(2)
    expect(indexTs).not.toContain('querySelector<HTMLElement>(".settings-modal")?.addEventListener("pointerdown"')
    expect(indexTs).toContain('syncSettingsPaneSig("models")')
    expect(indexTs).toContain('syncSettingsPaneSig("providers")')

    // Handler klik-luar hanya di-reset setelah early return skipIfSame / tab lain,
    // agar refresh RPC latar belakang tidak mematikan penutupan search.
    const renderFnStart = indexTs.indexOf("function renderSettingsPane(")
    const renderFnHead = indexTs.slice(renderFnStart, renderFnStart + 900)
    const skipReturnIdx = renderFnHead.indexOf("if (skipIfSame && sig === lastSettingsPaneSig)")
    const resetIdx = renderFnHead.indexOf("closeSettingsSearchOnExternalClick = null")
    expect(skipReturnIdx).toBeGreaterThan(-1)
    expect(resetIdx).toBeGreaterThan(skipReturnIdx)
  })

  test("shouldCloseSettingsSearch menangani area kosong, tombol baris provider, dan search slot", () => {
    const base = {
      inSearchSlot: false,
      inModelEntry: false,
      inProviderRow: false,
      inInteractiveControl: false,
    }
    // Area kosong pane, header, sidebar, backdrop, atau area modal lain selalu menutup.
    expect(shouldCloseSettingsSearch("pointerdown", base)).toBe(true)
    expect(shouldCloseSettingsSearch("click", base)).toBe(true)
    // Di dalam slot pencarian maupun baris model tetap terbuka.
    expect(shouldCloseSettingsSearch("pointerdown", { ...base, inSearchSlot: true })).toBe(false)
    expect(shouldCloseSettingsSearch("click", { ...base, inSearchSlot: true })).toBe(false)
    expect(shouldCloseSettingsSearch("pointerdown", { ...base, inModelEntry: true })).toBe(false)
    expect(shouldCloseSettingsSearch("click", { ...base, inModelEntry: true })).toBe(false)
    // Baris provider: pointerdown ditunda agar tombol aman; click area kosong menutup.
    expect(shouldCloseSettingsSearch("pointerdown", { ...base, inProviderRow: true })).toBe(false)
    expect(shouldCloseSettingsSearch("click", { ...base, inProviderRow: true })).toBe(true)
    expect(
      shouldCloseSettingsSearch("click", { ...base, inProviderRow: true, inInteractiveControl: true }),
    ).toBe(false)
  })

  test("hardening Settings: guard deleting/testing, focus key, focus trap, dan token warna", () => {
    const indexTs = readFileSync(resolve(import.meta.dir, "../src/mainview/index.ts"), "utf8")
    const css = readFileSync(resolve(import.meta.dir, "../src/mainview/styles.css"), "utf8")

    expect(indexTs).toContain("if (settingsRuntime.provider.deleting)")
    expect(indexTs).toContain("if (settingsRuntime.provider.testing)")
    expect(indexTs).toContain("const providerFormBusy = settingsRuntime.provider.saving || settingsRuntime.provider.testing")
    expect(indexTs).toContain("cancelProviderDeleteOnExternalClick")
    expect(indexTs).toContain("providerMorphTimerId")
    expect(indexTs).toContain("providerTestEpoch")
    expect(indexTs).toContain('"data-toggle-model-search"')
    expect(indexTs).toContain('"data-edit-prov"')
    expect(indexTs).toContain('"data-pick-model"')
    expect(indexTs).toContain('if (e.key === "Tab")')
    expect(indexTs).toContain('isEn ? "Add" : "Tambah"')
    expect(indexTs).toContain('isEn ? "Syncing…" : "Menyinkronkan…"')

    const eyeRule = /\.provider-key-eye\s*\{([^}]*)\}/s.exec(css)?.[1] ?? ""
    expect(eyeRule).toContain("color: var(--muted);")
    expect(eyeRule).not.toContain("#fff")
    const headingRule = /\.model-picker-heading\s*\{([^}]*)\}/s.exec(css)?.[1] ?? ""
    expect(headingRule).toContain("flex-wrap: nowrap;")
  })
})
