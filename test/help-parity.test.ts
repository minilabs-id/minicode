// Paritas registri help: parser flag ↔ `--help` ↔ `--help --json` ↔ docs,
// perintah builtin/driver ↔ tabel slash docs ID+EN, dan kunci keyboard ↔ i18n.
// Menjaga agar drift yang ditemukan audit 2026-12-16 tidak kambuh.

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { CLI_FLAG_SPECS } from "../cli/args.ts"
import {
  BUILTIN_COMMANDS,
  DRIVER_HELP_COMMANDS,
  HELP_GROUPS,
  KEYBOARD_HELP,
} from "../cli/commands.ts"
import { buildHelpJson, HELP } from "../cli/help.ts"
import { en } from "../src/ui/i18n/en.ts"
import { id } from "../src/ui/i18n/id.ts"

const root = join(import.meta.dir, "..")
const readDoc = (rel: string): string => readFileSync(join(root, rel), "utf8")

const json = buildHelpJson() as { options: Array<{ flag: string; desc: string }> }
const jsonFlagTokens = new Set(
  json.options.flatMap((o) => o.flag.match(/-{1,2}[A-Za-z][\w-]*/g) ?? []),
)

/** Flag global yang menghadap pengguna (bukan flag subcommand). */
const GLOBAL_FLAGS = [
  "-h",
  "--help",
  "-v",
  "--version",
  "--verbose",
  "--cwd",
  "--allow-local-config",
  "--resume",
  "--adopt-task",
  "--model",
  "--provider",
  "--session",
  "-y",
  "--allow-all",
  "--ask",
  "--allowlist",
  "--max-steps",
  "--context-window",
  "--timeout",
  "--wall-timeout",
  "--autonomous",
  "--max-epochs",
  "--max-cost-hour",
  "--takeover",
  "--standalone",
  "--interactive",
  "--verify",
  "--sandbox",
  "--ratelimit",
  "--budget",
  "--budget-strict",
  "--tool-scope",
  "--work-mode",
  "--mode",
  "--tui",
  "--enable-scheduler",
  "--runtime",
  "--json",
]

function hasFlagToken(text: string, flag: string): boolean {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`${escaped}(?![\\w-])`).test(text)
}

describe("paritas flag global", () => {
  test("setiap flag global ada di CLI_FLAG_SPECS, teks HELP, dan --help --json", () => {
    for (const flag of GLOBAL_FLAGS) {
      expect(Object.hasOwn(CLI_FLAG_SPECS, flag), `parser: ${flag}`).toBe(true)
      expect(hasFlagToken(HELP, flag), `HELP: ${flag}`).toBe(true)
      expect(jsonFlagTokens.has(flag), `help --json: ${flag}`).toBe(true)
    }
  })

  test("setiap opsi di --help --json punya padanan di teks HELP", () => {
    for (const option of json.options) {
      expect(
        hasFlagToken(HELP, option.flag.match(/-{1,2}[A-Za-z][\w-]*/g)![0]!),
        `HELP: ${option.flag}`,
      ).toBe(true)
    }
  })

  test("--plan tidak didokumentasikan sebagai flag (keputusan D5=B)", () => {
    expect(Object.hasOwn(CLI_FLAG_SPECS, "--plan")).toBe(false)
    for (const doc of ["docs/cli.md", "docs-en/cli.md", "docs-en/policy-sandbox.md"]) {
      expect(readDoc(doc)).not.toContain("--plan")
    }
  })
})

describe("paritas daftar perintah slash", () => {
  const registryNames = [
    ...BUILTIN_COMMANDS.map((c) => c.name),
    ...DRIVER_HELP_COMMANDS.map((c) => c.name),
  ]

  function docCommandNames(doc: string): Set<string> {
    const out = new Set<string>()
    for (const m of readDoc(doc).matchAll(/^\| `\/([a-z][a-z-]*)/gm)) out.add(m[1]!)
    return out
  }

  test("setiap perintah registry muncul di tabel slash docs ID dan EN", () => {
    for (const doc of ["docs/repl.md", "docs-en/repl.md"]) {
      const documented = docCommandNames(doc)
      for (const name of registryNames) {
        expect(documented.has(name), `${doc} tidak menyebut /${name}`).toBe(true)
      }
    }
  })

  test("/shell ada di registry, teks HELP, dan docs", () => {
    expect(registryNames).toContain("shell")
    expect(HELP).toContain("/shell")
    for (const doc of ["docs/repl.md", "docs-en/repl.md"]) {
      expect(docCommandNames(doc).has("shell"), doc).toBe(true)
    }
  })

  test("/sessions mengiklankan argumen archived|all di registry dan docs", () => {
    const reg = [...BUILTIN_COMMANDS, ...DRIVER_HELP_COMMANDS].find((c) => c.name === "sessions")
    expect(reg?.args).toContain("archived")
    expect(reg?.args).toContain("all")
    for (const doc of ["docs/repl.md", "docs-en/repl.md"]) {
      expect(readDoc(doc)).toContain("archived")
    }
  })

  test("HELP_GROUPS mencakup tepat seluruh perintah registry (tanpa duplikat/hilang)", () => {
    const grouped = HELP_GROUPS.flatMap((g) => g.names)
    expect(new Set(grouped).size).toBe(grouped.length)
    expect([...grouped].sort()).toEqual([...registryNames].sort())
  })
})

describe("paritas keyboard help ↔ i18n", () => {
  test("setiap entri KEYBOARD_HELP punya kunci i18n di en dan id", () => {
    for (const [, key] of KEYBOARD_HELP) {
      expect(en[key], `en ${key}`).toBeTruthy()
      expect(id[key], `id ${key}`).toBeTruthy()
    }
  })

  test("pintasan undo/yank/seleksi/esc-esc terdokumentasi di /help keys", () => {
    const labels = KEYBOARD_HELP.map(([label]) => label)
    expect(labels).toContain("ctrl+z")
    expect(labels).toContain("ctrl+y")
    expect(labels.some((l) => l.includes("shift+left"))).toBe(true)
    expect(labels.some((l) => l.includes("esc esc"))).toBe(true)
  })

  test("docs repl ID+EN menyebut ctrl+z, ctrl+y, dan seleksi shift", () => {
    for (const doc of ["docs/repl.md", "docs-en/repl.md"]) {
      const text = readDoc(doc)
      expect(text, doc).toContain("ctrl+z")
      expect(text, doc).toContain("ctrl+y")
      expect(text.toLowerCase(), doc).toContain("shift+")
    }
  })
})
