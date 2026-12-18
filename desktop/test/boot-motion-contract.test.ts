// Kontrak motion boot (audit motion B1–B3, plan Fase C/D).
//
// Invarian yang mahal kalau kambuh:
//   1. Splash tidak tampil sendiri: default tersembunyi, hanya `.is-revealed` yang tampil.
//      Kalau CSS ini kembali ke `opacity: 1` tanpa reveal, boot cepat menampilkan kilatan
//      logo setengah jadi.
//   2. Tidak ada animasi loop di splash: 62 anak SVG dianimasikan sebagai paint, bukan
//      compositor. Entrance hanya `boot-cell-assemble` (sekali jalan).
//   3. Entrance konten ditahan selama splash menutup (`.is-booting`).
//   4. JS menyediakan ambang reveal + dwell, dan watchdog boot.

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const ROOT = join(import.meta.dir, "..")
const css = readFileSync(join(ROOT, "src/mainview/styles.css"), "utf8")
const html = readFileSync(join(ROOT, "src/mainview/index.html"), "utf8")
const ts = readFileSync(join(ROOT, "src/mainview/index.ts"), "utf8")

describe("kontrak motion boot", () => {
  test("splash default tersembunyi dan hanya tampil lewat .is-revealed", () => {
    const block = css.slice(css.indexOf(".boot-splash {"), css.indexOf(".boot-splash.closing"))
    expect(block).toContain("visibility: hidden")
    expect(css).toContain(".boot-splash.is-revealed")
    expect(block).toContain("visibility: visible")
  })

  test("tidak ada animasi loop di splash", () => {
    // Hanya satu keyframe boot yang boleh ada: entrance sekali jalan. Wave/levitate
    // dihapus karena 62 anak SVG dianimasikan sebagai paint, bukan compositor.
    const bootKeyframes = [...css.matchAll(/@keyframes\s+(boot-[\w-]+)/g)].map((m) => m[1])
    expect(bootKeyframes).toEqual(["boot-cell-assemble"])
    const cell = css.slice(css.indexOf(".boot-cell {"), css.indexOf(".boot-splash-copy"))
    expect(cell).not.toContain("infinite")
  })

  test("entrance konten ditahan selama boot", () => {
    expect(html).toContain('class="is-booting"')
    expect(css).toContain(".is-booting .welcome-empty")
  })

  test("JS punya ambang reveal, dwell minimum, dan watchdog", () => {
    expect(ts).toContain("BOOT_SPLASH_DELAY_MS")
    expect(ts).toContain("BOOT_SPLASH_MIN_VISIBLE_MS")
    expect(ts).toContain("BOOT_WATCHDOG_MS")
    expect(ts).toContain("boot-splash-retry")
    expect(ts).toContain('classList.remove("is-booting")')
  })
})
