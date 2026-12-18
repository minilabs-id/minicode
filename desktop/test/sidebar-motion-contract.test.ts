// Kontrak motion sidebar (audit 2026-12-14, S1–S4).
//
// Empat invarian yang mahal kalau kambuh:
//   1. Buka/tutup folder TIDAK menganimasi tinggi (`max-height`): isi yang
//      beranimasi (opacity/transform) dan tinggi di-snap sekali oleh JS.
//   2. Baris tertutup tidak bisa difokus (`inert` + `aria-hidden`).
//   3. Section Live tampil/hilang lewat jalur yang sadar-pointer, supaya target klik tidak
//      bergeser tepat saat ditekan.
//   4. Baris Live memakai keyed-diff (bukan `innerHTML` massal), dan hanya baris baru yang
//      mendapat entrance.

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const ROOT = join(import.meta.dir, "..")
const css = readFileSync(join(ROOT, "src/mainview/styles.css"), "utf8")
const ts = readFileSync(join(ROOT, "src/mainview/index.ts"), "utf8")

describe("kontrak motion sidebar", () => {
  test("folder: tinggi di-snap, isi yang beranimasi dua arah", () => {
    // Tidak ada lagi transisi tinggi (dulu reflow seluruh daftar tiap frame).
    expect(css).not.toContain("transition: max-height")
    expect(css).toContain(".sb-project-sessions.is-revealing")
    expect(css).toContain("@keyframes sb-sessions-reveal")
    expect(css).toContain(".sb-project-sessions.is-collapsing")
    expect(ts).toContain('classList.add("just-expanded", "is-collapsing")')
    expect(ts).toContain('classList.add("just-expanded", "is-revealing")')
    expect(ts).toContain("setProjectSessionsCollapsed(bodyEl, collapsed, false)")
    expect(ts).toContain("setProjectSessionsCollapsed(sessions, collapsed, true)")
    expect(ts).not.toContain("sessions.hidden = collapsed")
  })

  test("sidebar: isi dipatok, hanya lebar luar yang beranimasi", () => {
    // `padding` tidak ikut dianimasikan (isi tidak bergeser horizontal tiap frame).
    const start = css.indexOf(".app-sidebar {")
    const block = css.slice(start, css.indexOf("}", start))
    expect(block).not.toContain("padding var(--dur-smooth)")
    expect(block).toContain("width var(--dur-smooth)")
    // Lebar isi memakai patokan tetap dari JS, bukan lebar yang sedang berubah.
    expect(css).toContain("width: var(--sb-content-w, 100%)")
    expect(ts).toContain('"--sb-content-w"')
    expect(ts).toContain("function sidebarPad(")
  })

  test("folder tertutup tidak bisa difokus (inert + aria-hidden)", () => {
    expect(ts).toContain('toggleAttribute("inert", collapsed)')
    expect(ts).toContain('bodyEl.setAttribute("aria-hidden", "true")')
  })

  test("Live tampil/hilang lewat jalur sadar-pointer", () => {
    expect(ts).toContain("setSidebarLiveVisible(")
    expect(ts).toContain("applyLiveVisibility(")
    expect(ts).toContain('elSidebar.matches(":hover")')
    expect(ts).toContain("}, 400)")
    // Kelas .hidden tetap ada (dikunci sidebar-live.test.ts), hanya jalurnya yang berubah.
    expect(css).toContain(".sb-live.hidden")
  })

  test("baris Live keyed-diff, bukan innerHTML massal", () => {
    expect(ts).toContain("liveRowEls")
    expect(ts).not.toContain("elSidebarLiveList.innerHTML = items")
    expect(css).toContain(".sb-live-item.is-new")
    // Entrance hanya untuk baris baru; base row tidak beranimasi.
    expect(css).not.toMatch(/\.sb-live-item\s*\{[^}]*animation:/s)
  })

  test("chevron berputar, bukan tukar glyph", () => {
    expect(css).toContain('.sb-project-toggle[aria-expanded="true"] .sb-project-chevron')
    expect(css).toContain("transform: rotate(90deg)")
    expect(ts).not.toContain('biIcon(collapsed ? "chevron-right" : "chevron-down", "sb-project-chevron")')
  })
})
