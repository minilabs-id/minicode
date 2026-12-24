import { readdirSync, readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

/** Baca berkas teks dengan EOL dinormalkan ke LF agar assertion lintas-OS stabil. */
export function readText(path: string | URL, _encoding?: BufferEncoding): string {
  return readFileSync(path, "utf8").replace(/\r\n/g, "\n")
}

/**
 * Gabungan seluruh sumber TypeScript renderer. Dipakai assertion kontrak UI
 * agar tahan terhadap pemecahan modul (mis. settings-*.ts) — yang dicari
 * adalah keberadaan perilaku, bukan lokasi berkasnya.
 */
export function readMainviewSource(): string {
  const dir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "mainview")
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".ts"))
    .sort()
  return files.map((name) => readText(resolve(dir, name))).join("\n")
}
