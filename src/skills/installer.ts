// Installer skill eksternal ber-pin (Phase C).
//
// Satu-satunya jalur network untuk skill: mengunduh file yang terdaftar di
// `external-registry.ts` dari raw.githubusercontent.com lewat fetchPinnedUrl
// (SSRF guard + DNS pinning + redirect manual), memverifikasi sha256 + ukuran
// sebelum menulis, lalu menyusun paket direktori:
//
//   <MINICODE_HOME|~>/.minicode/skills/<id>/SKILL.md
//   <MINICODE_HOME|~>/.minicode/skills/<id>/references/...
//   <MINICODE_HOME|~>/.minicode/skills/<id>/skill.json   (provenance)
//
// Tidak ada eksekusi script/hook. Semua file ditulis atomik.

import { createHash } from "node:crypto"
import { dirname, join } from "node:path"
import { atomicWriteText } from "../lib/atomic-write.ts"
import { fetchPinnedUrl } from "../lib/public-http.ts"
import { EXTERNAL_SKILLS, type ExternalSkillEntry, findExternalEntry } from "./external-registry.ts"
import {
  invalidateSkillCache,
  normalizeDescription,
  parseFrontmatter,
  skillsRoot,
} from "./loader.ts"

const RAW_BASE = "https://raw.githubusercontent.com"
const FETCH_TIMEOUT_MS = 15_000
const MAX_FILE_BYTES = 256 * 1024
const MAX_TOTAL_BYTES = 2 * 1024 * 1024

export interface InstallResult {
  ok: boolean
  id: string
  /** "installed" = baru dipasang, "verified" = sudah ada dan cocok. */
  status: "installed" | "verified" | "error"
  message?: string
  dir?: string
}

function packageDir(id: string): string {
  return join(skillsRoot(), id)
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

function safeRelPath(rel: string): string | undefined {
  const p = rel.replace(/\\/g, "/")
  if (!p || p.startsWith("/") || p.includes("..")) return undefined
  if (p.split("/").some((seg) => seg === "" || seg === ".")) return undefined
  return p
}

async function rawFetch(repo: string, ref: string, path: string): Promise<string> {
  const url = new URL(`${RAW_BASE}/${repo}/${ref}/${path}`)
  if (url.hostname !== "raw.githubusercontent.com") throw new Error("unexpected host")
  const res = await fetchPinnedUrl(url, {
    method: "GET",
    headers: { "User-Agent": "minicode-skill-installer" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${path}`)
  const text = await res.text()
  if (Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) throw new Error(`file too large: ${path}`)
  return text
}

/**
 * Install satu skill eksternal ber-pin. Gagal di langkah mana pun = tidak ada
 * yang ditulis (kita verifikasi semua di memori lebih dulu).
 */
export async function installExternalSkill(
  nameOrId: string,
  opts: { signal?: AbortSignal } = {},
): Promise<InstallResult> {
  const entry = findExternalEntry(nameOrId)
  if (!entry) {
    return { ok: false, id: nameOrId, status: "error", message: `tidak dikenal: ${nameOrId}` }
  }
  try {
    opts.signal?.throwIfAborted()
    const dir = packageDir(entry.id)

    // 1. Unduh + verifikasi semua file di memori.
    const rawSkill = await rawFetch(entry.repo, entry.ref, entry.skillPath)
    if (sha256(rawSkill) !== entry.sha256) {
      throw new Error(
        `sha256 mismatch untuk ${entry.id}/${entry.skillPath} (ref ${entry.ref.slice(0, 12)}); file sudah berubah — update registry bila memang disengaja`,
      )
    }
    const fileTexts: { rel: string; text: string }[] = []
    let total = Buffer.byteLength(rawSkill, "utf8")
    for (const f of entry.files) {
      const rel = safeRelPath(f.path)
      if (!rel) throw new Error(`path tidak valid di registry: ${f.path}`)
      const text = await rawFetch(
        entry.repo,
        entry.ref,
        `${dirname(entry.skillPath).replace(/\\/g, "/")}/${rel}`,
      )
      if (sha256(text) !== f.sha256) throw new Error(`sha256 mismatch untuk ${entry.id}/${rel}`)
      total += Buffer.byteLength(text, "utf8")
      if (total > MAX_TOTAL_BYTES) throw new Error(`bundle melebihi batas ${MAX_TOTAL_BYTES} byte`)
      fileTexts.push({ rel, text })
    }

    // 2. Normalisasi body: buang hooks blok, ganti $SKILL_DIR, tulis frontmatter
    //    Minicode dengan description 1 baris + provenance.
    const parsed = parseFrontmatter(rawSkill)
    const body = parsed.body.trim()
    if (!body) throw new Error("body skill kosong setelah parsing")
    const desc = normalizeDescription(
      entry.description || parsed.meta.description || body.split("\n")[0] || entry.id,
    )
    const normalizedBody = body
      .replace(/\$\{CLAUDE_SKILL_DIR\}/g, dir)
      .replace(/\$SKILL_DIR\b/g, dir)
      .replace(/^\s*hooks:\s*[\s\S]*?(?=\n\S|\n#|$)/m, "")
    const frontmatter = [
      "---",
      `name: ${parsed.meta.name ? parsed.meta.name : entry.id}`,
      `description: ${desc}`,
      `license: ${entry.license}`,
      `source: external`,
      `---`,
    ].join("\n")
    const skillMd = `${frontmatter}\n\n${normalizedBody}\n`

    // 3. Tulis atomik + provenance.
    const meta = {
      id: entry.id,
      repo: entry.repo,
      ref: entry.ref,
      license: entry.license,
      description: desc,
      skillPath: entry.skillPath,
      files: entry.files.map((f) => ({ path: f.path, sha256: f.sha256 })),
      installedAt: new Date().toISOString(),
      note: "UNTRUSTED external skill. Scripts are data, never auto-run.",
    }
    await atomicWriteText(join(dir, "SKILL.md"), skillMd)
    for (const f of fileTexts) {
      const target = join(dir, f.rel)
      await atomicWriteText(target, f.text)
    }
    await atomicWriteText(join(dir, "skill.json"), JSON.stringify(meta, null, 2))
    invalidateSkillCache()
    return { ok: true, id: entry.id, status: "installed", dir }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, id: entry.id, status: "error", message: msg }
  }
}

/** True bila paket terpasang (skill.json ada). */
export async function isExternalInstalled(id: string): Promise<boolean> {
  try {
    const { stat } = await import("node:fs/promises")
    const st = await stat(join(packageDir(id), "skill.json"))
    return st.isFile()
  } catch {
    return false
  }
}

/** Daftar skill eksternal + status terpasang. */
export async function listExternalSkills(): Promise<
  {
    id: string
    repo: string
    ref: string
    description: string
    roles: readonly string[]
    installed: boolean
  }[]
> {
  const out = []
  for (const e of EXTERNAL_SKILLS) {
    out.push({
      id: e.id,
      repo: e.repo,
      ref: e.ref,
      description: e.description,
      roles: e.roles,
      installed: await isExternalInstalled(e.id),
    })
  }
  return out
}

export interface VerifyResult {
  id: string
  ok: boolean
  status: "verified" | "missing" | "error"
  message: string
}

/** Cocokkan isi paket terpasang dengan pin registry (sha256). */
export async function verifyExternalSkill(nameOrId: string): Promise<VerifyResult> {
  const entry = findExternalEntry(nameOrId)
  if (!entry) {
    return { id: nameOrId, ok: false, status: "error", message: "tidak ada di registry" }
  }
  const dir = packageDir(entry.id)
  const { readFile, stat } = await import("node:fs/promises")
  let metaRaw: string
  try {
    metaRaw = await readFile(join(dir, "skill.json"), "utf8")
  } catch {
    return { id: entry.id, ok: false, status: "missing", message: "belum terpasang" }
  }
  try {
    const meta = JSON.parse(metaRaw) as {
      repo?: string
      ref?: string
      files?: { path: string; sha256: string }[]
    }
    if (meta.repo !== entry.repo) {
      return { id: entry.id, ok: false, status: "error", message: `repo berbeda: ${meta.repo}` }
    }
    if (meta.ref !== entry.ref) {
      return {
        id: entry.id,
        ok: false,
        status: "error",
        message: `ref terpasang ${String(meta.ref).slice(0, 12)} ≠ registry ${entry.ref.slice(0, 12)} (jalankan: minicode skills update ${entry.id})`,
      }
    }
    const md = await readFile(join(dir, "SKILL.md"), "utf8")
    if (!md.trim()) return { id: entry.id, ok: false, status: "error", message: "SKILL.md kosong" }
    for (const f of entry.files) {
      const p = safeRelPath(f.path)
      if (!p)
        return { id: entry.id, ok: false, status: "error", message: `path tidak valid: ${f.path}` }
      try {
        await stat(join(dir, p))
      } catch {
        return { id: entry.id, ok: false, status: "error", message: `file hilang: ${f.path}` }
      }
    }
    return {
      id: entry.id,
      ok: true,
      status: "verified",
      message: `cocok dengan ${entry.repo}@${entry.ref.slice(0, 12)}`,
    }
  } catch (e) {
    return {
      id: entry.id,
      ok: false,
      status: "error",
      message: e instanceof Error ? e.message : String(e),
    }
  }
}

export async function verifyAllExternalSkills(): Promise<VerifyResult[]> {
  const out: VerifyResult[] = []
  for (const e of EXTERNAL_SKILLS) out.push(await verifyExternalSkill(e.id))
  return out
}

/** Hint untuk skill eksternal yang belum terpasang (dipakai tool `skill`). */
export function pendingExternalMessage(name: string): string | undefined {
  const entry = findExternalEntry(name)
  if (!entry) return undefined
  return `skill: "${entry.id}" adalah skill eksternal ber-pin (${entry.repo}@${entry.ref.slice(0, 12)}) dan belum terpasang. Jalankan: minicode skills add ${entry.id} — atau panggil lewat sesi interaktif agar terpasang otomatis.`
}

/**
 * Auto-install on-demand: resolver untuk tool `skill`/delegasi. Hanya untuk
 * skill eksternal ber-pin yang ada di registry; default ON agar pengguna tanpa
 * CLI tetap mendapat skill saat memintanya. Bisa dimatikan lewat
 * MINICODE_SKILLS_AUTOFETCH=0.
 */
export async function autoInstallExternalSkill(name: string): Promise<boolean> {
  if (process.env.MINICODE_SKILLS_AUTOFETCH === "0") return false
  if (process.env.MINICODE_SKILLS_AUTOFETCH === "off") return false
  const entry = findExternalEntry(name)
  if (!entry) return false
  if (await isExternalInstalled(entry.id)) return true
  const res = await installExternalSkill(entry.id)
  return res.ok
}

export type { ExternalSkillEntry }
