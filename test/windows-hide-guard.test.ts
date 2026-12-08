import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"

const ROOT = resolve(import.meta.dir, "..")

/**
 * Daftar file TTY interaktif CLI yang sengaja mewarisi konsol user (`stdio: "inherit"`)
 * sehingga tidak boleh menyembunyikan jendela konsol di Windows.
 */
const INTERACTIVE_TTY_ALLOWLIST = new Set(["cli/auto-update.ts", "cli/commands.ts", "cli/tui.ts"])

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (
      ent.name === "node_modules" ||
      ent.name === "dist" ||
      ent.name === "build" ||
      ent.name === ".git"
    ) {
      continue
    }
    const full = join(dir, ent.name)
    if (ent.isDirectory()) {
      walkTsFiles(full, out)
    } else if (/\.(ts|tsx|js|mjs|cjs)$/.test(ent.name) && !/\.(test|spec)\./.test(ent.name)) {
      out.push(full)
    }
  }
  return out
}

describe("Windows console flash guard (windowsHide: true)", () => {
  test("seluruh spawn/execFile non-interaktif di src/, cli/, dan desktop/src/ menyetel windowsHide: true", () => {
    const files = [
      ...walkTsFiles(join(ROOT, "src")),
      ...walkTsFiles(join(ROOT, "cli")),
      ...walkTsFiles(join(ROOT, "desktop", "src")),
    ]
    const violations: string[] = []

    for (const abs of files) {
      const rel = relative(ROOT, abs).replace(/\\/g, "/")
      if (INTERACTIVE_TTY_ALLOWLIST.has(rel)) continue
      const txt = readFileSync(abs, "utf8")
      if (!/child_process/.test(txt)) continue
      const lines = txt.split(/\r?\n/)
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!
        // Abaikan baris impor, deklarasi, komentar (`//`, `/*`, `*`), serta pemanggilan regex `.exec(`
        if (/^\s*(import|export|function|const\s+\w+\s*=\s*promisify|\/\/|\/\*|\*)/.test(line)) {
          continue
        }
        const directCall =
          /(?<!\.)\b(spawn|spawnSync|execFile|execFileSync|execFileAsync|exec|execSync|execAsync)\s*\(/.test(
            line,
          )
        const wrappedSpawnCall = /\?\?\s*spawn\s*\)\s*\(/.test(line)
        if (!directCall && !wrappedSpawnCall) continue
        const snippet = lines.slice(i, Math.min(lines.length, i + 25)).join("\n")
        if (!/windowsHide\s*:\s*true/.test(snippet)) {
          violations.push(`${rel}:${i + 1}: ${line.trim()}`)
        }
      }
    }

    expect(violations).toEqual([])
  })
})
