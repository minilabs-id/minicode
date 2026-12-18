// Gerbang kontrak motion (audit 2026-12-14, M1/M3/M9).
//
// Empat invarian yang mahal kalau kambuh:
//   1. Semua `var(--x)` di styles.css benar-benar terdefinisi (M1: `--ease-snap`
//      duduk di posisi durasi pada shorthand → seluruh transisi mati diam-diam).
//   2. Tidak ada `animation` di subtree transkrip: turn dibangun ulang lewat
//      `innerHTML` tiap frame streaming, jadi animasinya restart terus (M9).
//   3. Durasi di `animation`/`transition` hanya lewat token, bukan angka bebas (M3).
//   4. Setiap animasi `infinite` punya pasangan `prefers-reduced-motion`.
//
// Gaya pengujian sama dengan test Desktop lain: membaca sumber sebagai teks karena
// harness DOM belum ada (lihat keyboard-guard.test.ts).

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const ROOT = join(import.meta.dir, "..")
const css = readFileSync(join(ROOT, "src/mainview/styles.css"), "utf8")
const html = readFileSync(join(ROOT, "src/mainview/index.html"), "utf8")
const ts = readFileSync(join(ROOT, "src/mainview/index.ts"), "utf8")

type Rule = { selector: string; body: string; at: string[] }

/** Parser brace-matching sederhana; cukup untuk berkas ini (tanpa nested rule di luar at-rule). */
function parseRules(source: string): Rule[] {
  const clean = source.replace(/\/\*[\s\S]*?\*\//g, "")
  const out: Rule[] = []
  const stack: string[] = []
  let buf = ""
  for (const ch of clean) {
    if (ch === "{") {
      stack.push(buf.trim())
      buf = ""
    } else if (ch === "}") {
      const prelude = stack.pop() ?? ""
      const at = stack.filter((s) => s.startsWith("@"))
      if (prelude && !prelude.startsWith("@") && !at.some((a) => a.startsWith("@keyframes"))) {
        out.push({ selector: prelude, body: buf, at })
      }
      buf = ""
    } else {
      buf += ch
    }
  }
  return out
}

const rules = parseRules(css)
const norm = (s: string) => s.replace(/\s+/g, " ").trim()
/** Buang isi var(...) supaya fallback seperti `var(--ttl-ms, 1ms)` tidak dianggap durasi bebas. */
const dropVarFallbacks = (s: string) => s.replace(/var\([^()]*(?:\([^()]*\)[^()]*)*\)/g, "var()")

describe("kontrak motion", () => {
  test("setiap var(--x) di styles.css terdefinisi (CSS, HTML, atau JS)", () => {
    const defined = new Set([...css.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]))
    const setOutside = new Set(
      [...html.matchAll(/(--[\w-]+)/g), ...ts.matchAll(/(--[\w-]+)/g)].map((m) => m[1]),
    )
    const used = new Set([...css.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]))
    const missing = [...used].filter((k) => !defined.has(k) && !setOutside.has(k))
    expect(missing).toEqual([])
  })

  test("tidak ada animation di subtree transkrip yang dibangun ulang tiap frame", () => {
    const forbidden = /^\.(turn|act-chip|tool-|assistant-md|user-prompt|activity-|thinking-|segment-)/
    const offenders = rules
      .filter((r) => /(^|[\s;])animation(-[a-z]+)?:/.test(r.body))
      .flatMap((r) => r.selector.split(",").map(norm))
      .filter((sel) => forbidden.test(sel))
    expect(offenders).toEqual([])
  })

  test("durasi interaksi (transition) hanya lewat token", () => {
    // Cakupan: deklarasi `transition` (tempo interaksi) dan `animation` sekali-jalan.
    // Animasi loop (`infinite`) dan boot splash punya skala sendiri (1–3 s, stagger
    // 16/20 ms) — bukan kosakata tempo interaksi, jadi tidak diwajibkan token.
    // Pengecualian yang tercatat pemiliknya, bukan yang lolos diam-diam:
    const allowLiterals = new Set([
      ".sb-project-drop-line", // garis drop sidebar — wilayah agent motion/sidebar lain
    ])
    const offenders: string[] = []
    for (const rule of rules) {
      if (rule.at.some((a) => a.includes("prefers-reduced-motion")) && rule.body.includes("!important")) continue
      const sels = rule.selector.split(",").map(norm)
      if (sels.every((s) => s.startsWith(".boot-"))) continue
      if (/animation[^;]*infinite/.test(rule.body)) continue
      if (sels.some((s) => allowLiterals.has(s))) continue
      for (const decl of rule.body.matchAll(/(?:^|[\s;])(animation(?:-[a-z]+)?|transition(?:-[a-z]+)?)\s*:\s*([^;]+);/g)) {
        if (/\b\d+(\.\d+)?m?s\b/.test(dropVarFallbacks(decl[2]!))) {
          offenders.push(`${rule.selector} { ${decl[1]}: ${decl[2]!.trim()} }`)
        }
      }
    }
    expect(offenders).toEqual([])
  })

  test("setiap animation infinite punya pasangan prefers-reduced-motion", () => {
    const reduceRules = rules.filter((r) => r.at.some((a) => a.includes("prefers-reduced-motion")))
    const reduceSelectors = reduceRules
      .filter((r) => /animation:\s*none/.test(r.body))
      .flatMap((r) => r.selector.split(",").map(norm))
    const missing: string[] = []
    for (const rule of rules.filter((r) => /animation[^;]*infinite/.test(r.body))) {
      for (const sel of rule.selector.split(",").map(norm)) {
        const covered = reduceSelectors.some((rs) => rs === sel || sel.includes(rs) || rs.includes(sel))
        if (!covered) missing.push(sel)
      }
    }
    expect(missing).toEqual([])
  })
})
