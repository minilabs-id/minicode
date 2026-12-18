import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { inspectBashCommand } from "../src/policy/bash-guard.ts"

// Docs vs guard: setiap perintah contoh di dokumentasi WAJIB lolos
// bash-guard minicode sendiri. Kelas bug nyata: `docs/tools.md` dulu menyuruh
// `bun -e "import ..."`, yang justru ditolak guard ("inline interpreter code"),
// sehingga agent yang mengikuti dokumentasi selalu gagal.
//
// Cakupan sengaja dibatasi ke docs/tools.md: dokumen keamanan/adversarial
// memang memuat contoh perintah berbahaya sebagai materi, bukan instruksi.
const DOCS = ["docs/tools.md"]

/** Ambil isi blok ```bash ... ``` sebagai daftar baris perintah. */
export function bashCommandLines(markdown: string): string[] {
  const out: string[] = []
  let inBlock = false
  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.trimEnd()
    if (/^\s*```/.test(line)) {
      inBlock = !inBlock && /^\s*```bash\s*$/i.test(line)
      continue
    }
    if (!inBlock) continue
    const cmd = line.trim()
    if (!cmd || cmd.startsWith("#")) continue
    // Pseudo-code tool (mis. `bash({ cmd: "…", background: true })`) bukan shell.
    if (/^[a-z_]+\s*\(\{/i.test(cmd)) continue
    if (cmd.startsWith("...")) continue
    out.push(cmd)
  }
  return out
}

describe("docs: perintah contoh lolos bash-guard", () => {
  for (const doc of DOCS) {
    test(`${doc} tidak memuat perintah yang ditolak guard`, () => {
      const markdown = readFileSync(join(process.cwd(), doc), "utf8")
      const commands = bashCommandLines(markdown)
      expect(commands.length).toBeGreaterThan(0)
      const blocked = commands
        .map((cmd) => ({ cmd, verdict: inspectBashCommand(cmd) }))
        .filter(({ verdict }) => verdict.denied)
      expect(blocked.map(({ cmd }) => cmd)).toEqual([])
    })
  }

  test("ekstraktor hanya mengambil isi blok bash", () => {
    const md = [
      "```ts",
      "console.log('ignored')",
      "```",
      "```bash",
      "# komentar",
      "git status",
      "```",
    ].join("\n")
    expect(bashCommandLines(md)).toEqual(["git status"])
  })
})
