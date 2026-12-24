import { type Dirent, realpathSync, statSync } from "node:fs"
import { readdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { LIMITS } from "../constants.ts"
import { safeReadFileCapped } from "../lib/safe-open.ts"
import { isRealPathOutsideRoot } from "../policy/jail.ts"

export type SkillSource = "local" | "global" | "external"

export interface Skill {
  name: string
  description: string
  body: string // prompt template
  path: string
  /** Provenance paket (opsional): external = hasil install registry ber-pin. */
  source?: SkillSource
  /** Label asal manusiawi, mis. `blader/humanizer@<sha>` untuk skill eksternal. */
  sourceLabel?: string
  license?: string
  /** F4.1: frontmatter `disable-model-invocation: true` — skill HANYA via
   * `/nama` eksplisit, tak masuk katalog auto-pick system prompt. Untuk
   * workflow yang tak boleh dipicu model sendiri (deploy/rilis). */
  manualOnly: boolean
  /** F4.1: aset opsional gaya Zed — folder sibling `<nama>/` berisi
   * `scripts/` dan `references/` (daftar nama berkas, hanya info agar model
   * bisa membacanya via read_file; TIDAK dieksekusi otomatis). */
  assets: { scripts: string[]; references: string[] }
}

// Fungsi, bukan konstanta: MINICODE_HOME bisa diset setelah module load
// (pola sama dengan homeDir() di src/lib/db-path.ts).
export function skillsRoot(): string {
  return join(process.env.MINICODE_HOME || homedir(), ".minicode", "skills")
}
const LOCAL_SKILLS = ".minicode/skills"

export function normalizeDescription(raw: string): string {
  return raw
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240)
}

export function parseFrontmatter(txt: string): { meta: Record<string, string>; body: string } {
  const meta: Record<string, string> = {}
  let body = txt
  if (txt.startsWith("---")) {
    // find closing --- at start of line (avoid body "---" hr)
    const end = txt.indexOf("\n---", 3)
    if (end !== -1) {
      const closeEnd = end + 4 // \n--- + \n?
      const lines = txt.slice(3, end).split("\n")
      let i = 0
      while (i < lines.length) {
        const line = lines[i]!
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith("#")) {
          i++
          continue
        }
        const idx = trimmed.indexOf(":")
        if (idx <= 0) {
          i++
          continue
        }
        const key = trimmed.slice(0, idx).trim()
        let val = trimmed.slice(idx + 1).trim()
        // Block scalar YAML-ish (`|`, `>`, `|-`, `>-`, ...) dipakai banyak
        // SKILL.md eksternal untuk description multi-baris.
        if (/^[|>][+-]?$/.test(val)) {
          const folded = val.startsWith(">")
          const block: string[] = []
          i++
          while (i < lines.length) {
            const next = lines[i]!
            if (next.trim() === "") {
              if (block.length > 0) block.push("")
              i++
              continue
            }
            if (/^\s/.test(next)) {
              block.push(next.trim())
              i++
              continue
            }
            break
          }
          const collected = folded ? block.filter(Boolean).join(" ") : block.join("\n")
          meta[key] = collected.trim()
          continue
        }
        if (
          (val.startsWith('"') && val.endsWith('"')) ||
          (val.startsWith("'") && val.endsWith("'"))
        ) {
          val = val.slice(1, -1)
        }
        meta[key] = val
        i++
      }
      body = txt.slice(closeEnd).trim()
      // strip leading --- line leftover
      if (body.startsWith("---")) body = body.slice(3).trim()
    }
  }
  return { meta, body }
}

const MAX_SKILL_DIR_DEPTH = 4

function slugSkillName(rawName: string): string {
  return rawName
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
}

interface PackageMeta {
  repo?: string
  ref?: string
  license?: string
  description?: string
}

async function readPackageMeta(pkgDir: string, root: string): Promise<PackageMeta> {
  try {
    const full = join(pkgDir, "skill.json")
    if (isRealPathOutsideRoot(full, root)) return {}
    const loaded = await safeReadFileCapped(full, root, 16_000)
    const parsed = JSON.parse(loaded.text) as Record<string, unknown>
    if (!parsed || typeof parsed !== "object") return {}
    const pick = (k: string): string | undefined =>
      typeof parsed[k] === "string" && (parsed[k] as string).trim()
        ? (parsed[k] as string).trim()
        : undefined
    return {
      repo: pick("repo"),
      ref: pick("ref"),
      license: pick("license"),
      description: pick("description"),
    }
  } catch {
    return {}
  }
}

async function loadSkillFromFile(
  full: string,
  root: string,
  source: SkillSource,
  fallbackName: string,
  assets: { scripts: string[]; references: string[] },
  pkgMeta?: PackageMeta,
): Promise<Skill | undefined> {
  let txt = ""
  let truncated = false
  try {
    const loaded = await safeReadFileCapped(full, root, LIMITS.SKILL_FILE_MAX_BYTES)
    txt = loaded.text
    truncated = loaded.truncated
  } catch {
    return undefined
  }
  if (!txt.trim()) return undefined
  const { meta, body: parsedBody } = parseFrontmatter(txt)
  const body = truncated
    ? `${parsedBody}\n\n… [skill truncated after first ${LIMITS.SKILL_FILE_MAX_BYTES} bytes]`
    : parsedBody
  const rawName = meta.name ?? fallbackName
  const name = slugSkillName(rawName) || rawName
  // F4.1: nilai truthy longgar ("true"/"1"/"yes", case-insensitive) —
  // frontmatter YAML-ish ditulis manusia, bukan mesin.
  const manualOnly = /^(true|1|yes)$/i.test((meta["disable-model-invocation"] ?? "").trim())
  const description = normalizeDescription(
    meta.description ?? pkgMeta?.description ?? body.split("\n")[0]?.slice(0, 100) ?? "",
  )
  const sourceLabel =
    source === "external" && pkgMeta?.repo
      ? `${pkgMeta.repo}@${(pkgMeta.ref ?? "unknown").slice(0, 12)}`
      : undefined
  const license = meta.license ?? pkgMeta?.license
  return {
    name,
    description,
    body,
    path: full,
    source,
    ...(sourceLabel ? { sourceLabel } : {}),
    ...(license ? { license } : {}),
    manualOnly,
    assets,
  }
}

async function loadPackageAssets(
  pkgDir: string,
  root: string,
): Promise<{ scripts: string[]; references: string[] }> {
  const out: { scripts: string[]; references: string[] } = { scripts: [], references: [] }
  const walk = async (sub: string, base: string, depth: number): Promise<void> => {
    if (depth > 3) return
    let entries: Dirent[]
    try {
      entries = await readdir(join(pkgDir, sub), { withFileTypes: true })
    } catch {
      return
    }
    for (const en of entries) {
      if (out.scripts.length + out.references.length >= 20) return
      const rel = `${base}/${en.name}`
      const full = join(pkgDir, sub, en.name)
      if (isRealPathOutsideRoot(full, root)) continue
      if (en.isDirectory()) {
        await walk(join(sub, en.name), rel, depth + 1)
        continue
      }
      if (!en.isFile() || en.name.startsWith(".")) continue
      if (sub === "scripts") out.scripts.push(rel.slice("scripts/".length))
      else out.references.push(rel.slice("references/".length))
    }
  }
  await walk("scripts", "scripts", 0)
  await walk("references", "references", 0)
  return out
}

async function isSkillPackageDir(dir: string): Promise<boolean> {
  try {
    const st = await stat(join(dir, "SKILL.md"))
    return st.isFile()
  } catch {
    return false
  }
}

async function loadDir(
  dir: string,
  out: Skill[],
  root: string = dir,
  depth = 0,
  visited: Set<string> = new Set(),
  source: SkillSource = "global",
) {
  if (depth > MAX_SKILL_DIR_DEPTH) return
  let realDir = dir
  try {
    realDir = realpathSync(dir)
  } catch {}
  if (visited.has(realDir)) return
  visited.add(realDir)
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const e of entries) {
    const full = join(dir, e.name)
    // Symlink escape (temuan audit #06): readdir+readFile mengikuti symlink,
    // sehingga skill/dir link keluar workspace ikut dimuat. Tolak yang
    // realpath-nya di luar root kepercayaannya (global vs proyek).
    if (isRealPathOutsideRoot(full, root)) continue
    if (e.isDirectory()) {
      // F4.1: folder aset sibling (<skill>/scripts|references) BUKAN wadah
      // skill — tanpa ini references/guide.md ikut dimuat sebagai skill
      // "guide" dan mengotori katalog. Terdeteksi via <skill>.md di parent.
      if ((e.name === "scripts" || e.name === "references") && (await isAssetDir(dir))) continue
      // Paket direktori gaya Agent Skills: <id>/SKILL.md + references/ + scripts/.
      if (await isSkillPackageDir(full)) {
        const pkgMeta = await readPackageMeta(full, root)
        const skill = await loadSkillFromFile(
          join(full, "SKILL.md"),
          root,
          pkgMeta.repo ? "external" : source,
          e.name,
          await loadPackageAssets(full, root),
          pkgMeta,
        )
        if (skill) out.push(skill)
        continue
      }
      // recursive berbatas kedalaman + anti-siklus symlink.
      await loadDir(full, out, root, depth + 1, visited, source)
      continue
    }
    if (!e.isFile() || !e.name.endsWith(".md")) continue
    const base = e.name.replace(/\.md$/, "")
    const skill = await loadSkillFromFile(
      full,
      root,
      source,
      base,
      await loadSkillAssets(dir, base, root),
    )
    if (skill) out.push(skill)
  }
}

/** F4.1: true bila `dir` adalah folder aset skill — yaitu `<base>/scripts`
 * atau `<base>/references` dengan `<base>.md` di parent-nya. Hanya dua nama
 * itu yang istimewa; folder skill biasa (mis. `deploy/`) tetap direkursi. */
async function isAssetDir(dir: string): Promise<boolean> {
  const base = basename(dir)
  try {
    await stat(join(dirname(dir), `${base}.md`))
    return true
  } catch {
    return false
  }
}
async function loadSkillAssets(
  dir: string,
  base: string,
  root: string,
): Promise<{ scripts: string[]; references: string[] }> {
  const empty = { scripts: [], references: [] }
  // base dari nama berkas .md sendiri (sudah lewat slug) — tanpa separator
  // path, jadi join aman; tetap lewat guard realpath per entri di bawah.
  if (base.includes("/") || base.includes("\\") || base === "" || base === "." || base === "..")
    return empty
  const out: { scripts: string[]; references: string[] } = { scripts: [], references: [] }
  for (const [key, sub] of [
    ["scripts", "scripts"],
    ["references", "references"],
  ] as const) {
    const subdir = join(dir, base, sub)
    let entries: Dirent[]
    try {
      entries = await readdir(subdir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const en of entries) {
      if (out[key].length >= 20) break
      if (!en.isFile() || en.name.startsWith(".")) continue
      const full = join(subdir, en.name)
      if (isRealPathOutsideRoot(full, root)) continue
      out[key].push(en.name)
    }
  }
  return out
}

let skillsCache: { key: string; at: number; skills: Skill[] } | undefined
const SKILLS_CACHE_TTL_MS = 5 * 60 * 1000
const SKILLS_LOCAL_CACHE_TTL_MS = 10 * 1000

function localSkillsStamp(dir: string): string {
  try {
    const st = statSync(dir)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return "none"
  }
}

export interface LoadSkillsOptions {
  /** Izinkan pemuatan skill lokal `<cwd>/.minicode/skills` (butuh `--allow-local-config`). */
  allowLocal?: boolean
}

export async function loadSkills(
  cwd = process.cwd(),
  opts: LoadSkillsOptions = {},
): Promise<Skill[]> {
  // Skill repo bisa diedit kapan saja: cache lokal memakai stamp mtime direktori
  // + TTL pendek (10 dtk) agar tidak memindai ulang tiap perakitan prompt.
  const now = Date.now()
  const allowLocal = opts.allowLocal === true
  const globalDir = skillsRoot()
  const localDir = resolve(cwd, LOCAL_SKILLS)
  const cacheKey = `${globalDir}::local=${allowLocal ? 1 : 0}::${allowLocal ? `${localDir}::${localSkillsStamp(localDir)}` : ""}`
  const ttl = allowLocal ? SKILLS_LOCAL_CACHE_TTL_MS : SKILLS_CACHE_TTL_MS
  if (skillsCache && skillsCache.key === cacheKey && now - skillsCache.at < ttl) {
    return skillsCache.skills
  }
  const skills: Skill[] = []
  await loadDir(globalDir, skills)
  if (allowLocal) {
    const localSkills: Skill[] = []
    await loadDir(
      resolve(cwd, LOCAL_SKILLS),
      localSkills,
      resolve(cwd, LOCAL_SKILLS),
      0,
      new Set(),
      "local",
    )
    if (localSkills.length > 0) {
      try {
        process.stderr.write(
          `[warn] skills: loaded ${localSkills.length} project skill(s) from ${LOCAL_SKILLS} (untrusted repo instructions)\n`,
        )
      } catch {}
      skills.push(...localSkills)
    }
  }
  // local overrides global by name
  const map = new Map<string, Skill>()
  for (const s of skills) map.set(s.name, s)
  const result = [...map.values()]
  skillsCache = { key: cacheKey, at: now, skills: result }
  return result
}

export function invalidateSkillCache(): void {
  skillsCache = undefined
}

export async function renderSkill(skill: Skill, args: string): Promise<string> {
  // Argumen user = data, bukan pola replacement. Replacer string membuat
  // `$&`, `` $` ``, `$'` dan `$1` di-artikan ulang oleh String.replace
  // (menggantikan seluruh kecocokan / menyisipkan grup tangkapan), sehingga
  // prompt skill bisa berubah diam-diam. Fungsi replacer memaksa literal.
  return skill.body.replace(/\{\{args\}\}/g, () => args).replace(/\$ARGUMENTS/g, () => args)
}

export async function findSkill(
  name: string,
  cwd = process.cwd(),
  opts: LoadSkillsOptions = {},
): Promise<Skill | undefined> {
  const all = await loadSkills(cwd, opts)
  return all.find((s) => s.name === name || s.name === name.replace(/^\//, ""))
}

export function skillsToSystemPrompt(skills: Skill[]): string {
  // F4.1: manualOnly TAK masuk katalog auto-pick — model tak boleh memicu
  // workflow berbahaya sendiri; user memanggil eksplisit via /nama (findSkill
  // tetap menemukannya). Aset dicantumkan sebagai petunjuk baca, bukan
  // eksekusi: model memakai read_file bila perlu.
  //
  // Budget: katalog ini hanya level 1 (name+description) dan DIBATASI baris
  // supaya tidak menghabiskan jatah system prompt; body dimuat lewat tool
  // `skill` saat benar-benar dipakai (progressive disclosure level 2).
  const auto = skills.filter((s) => !s.manualOnly)
  if (auto.length === 0) return ""
  const MAX_LINES = 30
  const shown = auto.slice(0, MAX_LINES)
  // `/nama` dipertahankan: itu token invokasi yang dikenal operator (tool
  // `skill` menerima bentuk dengan/tanpa slash). Aset (scripts/references)
  // SENGAJA tidak masuk katalog — level 3 progressive disclosure, baru disebut
  // saat body dimuat lewat tool, agar katalog tetap ~1 baris per skill.
  const line = (s: Skill): string => `- /${s.name}: ${normalizeDescription(s.description)}`
  const hidden = auto.length - shown.length
  return `\n# Available skills (load with the \`skill\` tool; operator may also use /name)\n${shown
    .map(line)
    .join(
      "\n",
    )}${hidden > 0 ? `\n- … (+${hidden} more; ask the operator or list ~/.minicode/skills)` : ""}`
}

/**
 * Katalog skill yang diskop per peran: baris `- /nama: deskripsi` dibatasi
 * jumlah dan panjang agar tidak memakan budget prompt.
 */
export function skillsForRole(
  skills: Skill[],
  role: { autoSkills?: readonly string[]; optionalSkills?: readonly string[] },
): Skill[] {
  const wanted = new Set<string>()
  for (const n of role.autoSkills ?? []) wanted.add(n)
  for (const n of role.optionalSkills ?? []) wanted.add(n)
  return skills.filter((s) => wanted.has(s.name) && !s.manualOnly)
}

export function roleSkillsCatalog(
  skills: Skill[],
  role: { autoSkills?: readonly string[]; optionalSkills?: readonly string[] },
): string {
  const scoped = skillsForRole(skills, role).slice(0, 5)
  if (scoped.length === 0) return ""
  const lines = scoped.map(
    (s) => `- /${s.name}: ${normalizeDescription(s.description).slice(0, 140)}`,
  )
  return `\n# Skills for this role (load with the \`skill\` tool)\n${lines.join("\n")}`
}

/**
 * Validasi relatif-path aset skill (`references/x.md`, `scripts/y.sh`).
 * Hanya nama berkas yang terdaftar yang boleh dibaca; path traversal ditolak.
 */
export function isListedSkillAsset(skill: Skill, relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "")
  if (!normalized || normalized.includes("..") || normalized.startsWith("/")) return false
  const [dir, ...rest] = normalized.split("/")
  const file = rest.join("/")
  if (!file) return false
  if (dir === "references") return skill.assets.references.includes(file)
  if (dir === "scripts") return skill.assets.scripts.includes(file)
  return false
}
