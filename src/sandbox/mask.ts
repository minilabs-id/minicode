import {
  chmodSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
import { StringDecoder } from "node:string_decoder"

/** Template env publik non-rahasia yang tetap diizinkan terbaca di sandbox (Opsi A). */
const SAFE_ENV_TEMPLATES: ReadonlySet<string> = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
])

const SKIP_DIRS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  ".minicode",
  "dist",
  "build",
  ".cache",
  "coverage",
])
const MAX_SCAN_DIRS = 2000
const MAX_SCAN_DEPTH = 8

/** Apakah nama file termasuk berkas `.env*` sensitif yang wajib dimasking. */
function isSensitiveEnvFileName(name: string): boolean {
  const lower = name.toLowerCase()
  if (SAFE_ENV_TEMPLATES.has(lower)) return false
  return lower === ".env" || lower.startsWith(".env.")
}

export interface SandboxMaskTargets {
  readonly hasMinicode: boolean
  /** Path relatif berformat POSIX terhadap workspace root (`".env"`, `"apps/a/.env.local"`). */
  readonly envFiles: readonly string[]
  /** True bila pemindaian terhenti oleh batas direktori/kedalaman sebelum seluruh subtree selesai. */
  readonly truncated: boolean
  readonly truncationReason?: "max-dirs" | "max-depth"
}

/**
 * Temukan `.minicode/` dan file `.env*` sensitif yang BENAR-BENAR ada di workspace.
 * Hanya mengembalikan path yang sudah eksis agar bind-mount read-only tidak pernah
 * menciptakan entri `.env` kosong di host.
 */
// Cache hasil scan per root, divalidasi stamp mtime root (+ .minicode) agar
// code_run berulang tidak menelusuri ulang hingga 2000 direktori. Perubahan
// di subdirektori dalam tidak terdeteksi sampai root/isi berubah: karena itu
// TTL pendek dipakai sebagai pengaman tambahan.
const MASK_SCAN_CACHE = new Map<
  string,
  { stamp: string; at: number; targets: SandboxMaskTargets }
>()
const MASK_SCAN_CACHE_MAX = 32
const MASK_SCAN_CACHE_TTL_MS = 2_000

function maskRootStamp(abs: string): string {
  try {
    const st = statSync(abs)
    const mini = existsSync(join(abs, ".minicode"))
    return `${st.mtimeMs}:${st.size}:${mini ? 1 : 0}`
  } catch {
    return "missing"
  }
}

export function discoverSandboxMaskTargets(
  cwd: string,
  opts?: { maxDirs?: number; maxDepth?: number },
): SandboxMaskTargets {
  const abs = resolve(cwd)
  let hasMinicode = false
  try {
    hasMinicode = existsSync(join(abs, ".minicode"))
  } catch {
    hasMinicode = false
  }
  const maxDirs = opts?.maxDirs ?? MAX_SCAN_DIRS
  const maxDepth = opts?.maxDepth ?? MAX_SCAN_DEPTH
  const cacheKey = `${abs}|${maxDirs}|${maxDepth}`
  const stamp = maskRootStamp(abs)
  const cached = MASK_SCAN_CACHE.get(cacheKey)
  if (cached && cached.stamp === stamp && Date.now() - cached.at < MASK_SCAN_CACHE_TTL_MS) {
    return cached.targets
  }
  const envFiles: string[] = []
  const queue: { dir: string; depth: number }[] = [{ dir: abs, depth: 0 }]
  let visitedDirs = 0
  let truncated = false
  let truncationReason: "max-dirs" | "max-depth" | undefined

  while (queue.length > 0) {
    if (visitedDirs >= maxDirs) {
      truncated = true
      truncationReason = "max-dirs"
      break
    }
    const { dir, depth } = queue.shift()!
    visitedDirs++
    let entries: Dirent[]
    try {
      // E-9: `readdirSync(..., { withFileTypes: true })` sudah membawa tipe
      // entri dari syscall yang sama. Memanggil `lstatSync` per entri menambah
      // ratusan syscall (baseline ~15ms) — di sini cukup sekali readdir per
      // direktori. `Dirent.isSymbolicLink()` tetap mendeteksi symlink tanpa
      // mengikuti targetnya (perilaku lstat lama dipertahankan persis).
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      const name = ent.name
      const full = join(dir, name)
      let isDir = ent.isDirectory()
      let isFileOrLink = ent.isFile() || ent.isSymbolicLink()
      // Fallback untuk FS yang mengembalikan DT_UNKNOWN pada readdir (XFS/NFS/FUSE):
      // tanpa lstatSync, `.env` di FS tersebut tidak pernah terdeteksi untuk dimasking.
      if (!isDir && !isFileOrLink) {
        try {
          const st = lstatSync(full)
          isDir = st.isDirectory()
          isFileOrLink = st.isFile() || st.isSymbolicLink()
        } catch {
          continue
        }
      }
      if (isDir) {
        if (!SKIP_DIRS.has(name)) {
          if (depth < maxDepth) {
            queue.push({ dir: full, depth: depth + 1 })
          } else {
            truncated = true
            truncationReason ??= "max-depth"
          }
        }
        continue
      }
      if (isFileOrLink && isSensitiveEnvFileName(name)) {
        const rel = relative(abs, full).replace(/\\/g, "/")
        if (rel && !rel.startsWith("..")) envFiles.push(rel)
      }
    }
  }
  envFiles.sort()
  const result: SandboxMaskTargets = {
    hasMinicode,
    envFiles,
    truncated,
    ...(truncationReason ? { truncationReason } : {}),
  }
  if (!truncated) {
    if (MASK_SCAN_CACHE.size >= MASK_SCAN_CACHE_MAX) {
      const oldest = MASK_SCAN_CACHE.keys().next().value
      if (oldest !== undefined) MASK_SCAN_CACHE.delete(oldest)
    }
    MASK_SCAN_CACHE.set(cacheKey, { stamp, at: Date.now(), targets: result })
  }
  return result
}

/**
 * Buat satu berkas kosong read-only (0 byte) di tempdir host untuk memasking
 * file `.env*` di dalam Docker/bwrap, lengkap dengan fungsi pembersihan idempoten.
 */
export function allocateEmptyMaskFile(needed: boolean): {
  path: string | null
  cleanup: () => void
} {
  if (!needed) return { path: null, cleanup: () => {} }
  let tempDir: string | null = null
  let cleaned = false
  try {
    tempDir = mkdtempSync(join(tmpdir(), "mc-sb-mask-"))
    const maskFile = join(tempDir, "empty-mask")
    writeFileSync(maskFile, "", { mode: 0o444 })
    try {
      chmodSync(maskFile, 0o444)
    } catch {}
    return {
      path: maskFile,
      cleanup: () => {
        if (cleaned || !tempDir) return
        cleaned = true
        try {
          rmSync(tempDir, { recursive: true, force: true })
        } catch {}
      },
    }
  } catch (err) {
    if (tempDir) {
      try {
        rmSync(tempDir, { recursive: true, force: true })
      } catch {}
    }
    // Fail-closed: bila file `.env*` ditemukan tetapi berkas masker kosong
    // gagal dibuat, jangan pernah meluncurkan sandbox tanpa masker.
    throw new Error(
      `failed to allocate sandbox .env mask file: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

/** Kolektor output proses (stdout+stderr) berbatas karakter untuk runner sandbox. */
export function createCappedOutputCollector(cap: number) {
  let out = ""
  let err = ""
  let truncated = false
  let flushed = false
  const outDecoder = new StringDecoder("utf8")
  const errDecoder = new StringDecoder("utf8")
  const appendText = (target: "out" | "err", s: string): void => {
    const cur = target === "out" ? out : err
    if (cur.length >= cap) {
      truncated = true
      return
    }
    const room = cap - cur.length
    if (s.length > room) truncated = true
    const piece = s.slice(0, Math.max(0, room))
    if (target === "out") out += piece
    else err += piece
  }
  const append = (target: "out" | "err", d: Buffer | string): void => {
    const s = typeof d === "string" ? d : (target === "out" ? outDecoder : errDecoder).write(d)
    appendText(target, s)
  }
  const flush = (): void => {
    if (flushed) return
    flushed = true
    appendText("out", outDecoder.end())
    appendText("err", errDecoder.end())
  }
  const format = () => {
    flush()
    const marker = truncated ? "\n… [output truncated]" : ""
    return {
      marker,
      output: (out + (err ? `\n[stderr]\n${err}` : "")).trim() + marker,
    }
  }
  return { append, format }
}
